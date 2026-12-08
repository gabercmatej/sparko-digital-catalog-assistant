/**
 * S7 core pipeline (CHAT_V2_PIPELINE=core): a model-first turn over typed tools. There is no intent router: the
 * model reads the state summary and the user's words and decides which tools to call. The guarantees are structural:
 *
 * - list changes only through `list_ops` (receipts, idempotent replay on (conversationId, turnId, op index), undo);
 * - every derived amount from `calculate` (integer cents, SPAR plus rule) or a catalog tool, each with a fact id;
 * - constraints only through `update_session` with a quote of the current user turn as evidence;
 * - the answer is validated against this turn's facts and receipts (one repair call, then violating sentences are
 *   dropped, then the deterministic renderer);
 * - state v3 is schema-validated, bounded and committed with CAS; a conflict re-reads and replays this turn's
 *   recorded ops on the fresh state (no lost update), and a corrupt state resets with one visible notice.
 *
 * Model calls use a per-call timeout and bounded retries with exponential backoff (429 / 5xx / 529 / network).
 * The whole turn has a deadline (CORE_TURN_DEADLINE_MS, below the route's maxDuration) and follows the turn's abort
 * signal (the browser went away): both are checked before every model call, tool call and commit, a model call in
 * flight is cancelled, and a stopped turn commits nothing (review H1).
 * Logs carry counts only (no message text, no identifiers).
 */
import Anthropic from "@anthropic-ai/sdk";
import { getCatalogRepository, type CatalogRepository } from "@/lib/catalog/repository";
import type { ChatAction, MessageBlock } from "@/lib/types";
import { costUsd, resolveModel } from "../config";
import type { ChatEngine, EngineEvent, EngineTurnInput, EngineUsage, ListReceipt, ToolContext, ToolDefinition, ToolResult } from "../contracts";
import type { V2EngineOptions } from "../engine";
import { FALLBACK_NOTICE, type FallbackReason } from "../fallback";
import type { ModelClient } from "../orchestrator";
import { chatCatalogMode, chatRepository, chatRetentionNotice, retainedExpiredOffer } from "../retention";
import { defaultSessionStore } from "../sessionStore";
import { createCatalogTools } from "../tools";
import { countUnions, grammarWeight, STRICT_UNION_BUDGET, strictSchemaProblems } from "../tools/schema";
import { createCalculateTool, type CalcData } from "./calculate";
import { degradedAnswer, type DegradedAnswer } from "./degraded";
import { buildValidateOptions, TurnEvidence } from "./evidence";
import { FactLedger } from "./facts";
import { applyListOps, createListOpsTool, type CoreStateHandle, type ListOp } from "./listOps";
import { CORE_SYSTEM_PROMPT, coreUserMessage, neutralizeData, stateSummary } from "./prompt";
import { COMMIT_FAILED_TEXT, receiptConfirmations, renderFallback, saveRequestedText, STATE_INVALID_TEXT, TURN_DEADLINE_TEXT } from "./renderer";
import { bounded, CORRUPT_STATE_NOTICE, emptyStateV3, isValidState, readStateV3, type StateV3 } from "./stateV3";
import { createCoreUpdateSessionTool, type SessionPatch } from "./updateSession";
import { dropSentences, dropViolatingSentences, validateAnswer } from "./validator";

export type CoreEngineOptions = V2EngineOptions & {
  /** Tool-use rounds before a forced final answer (default 6). */
  maxIterations?: number;
  /** Per model call timeout, ms (default 25 000). */
  timeoutMs?: number;
  /** Retries of a failed model call (default 2). */
  retries?: number;
  /** Backoff sleep (tests inject a no-op). */
  sleep?: (ms: number) => Promise<void>;
  maxTokens?: number;
  /** Whole-turn deadline, ms (default CORE_TURN_DEADLINE_MS). */
  deadlineMs?: number;
};

/**
 * Review H1: the whole core turn ends before this, well inside the route's `maxDuration = 60` s, so the turn always
 * ends with an honest answer instead of being killed mid-commit by the platform.
 */
export const CORE_TURN_DEADLINE_MS = 50_000;

const MAX_PRODUCTS = 8;
const MAX_COMMIT_ATTEMPTS = 3;
const STRICT_GRAMMAR_LIMIT = 83;

// ---------------------------------------------------------------- helpers

const ljubljana = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" });

function isoDate(d: Date): string {
  return ljubljana.format(d);
}

/** Local copy of the legacy tool → API mapping (the core must not import the legacy orchestrator at runtime). */
function toApiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toApiSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) out[k] = k === "enum" ? v : toApiSchema(v);
  const { type, enum: values, description, ...rest } = out;
  if (Array.isArray(type) && type.includes("null") && Array.isArray(values)) {
    const nonNull = type.filter((x) => x !== "null");
    const inner = { ...rest, type: nonNull.length === 1 ? nonNull[0] : nonNull, enum: values.filter((x) => x !== null) };
    return { ...(description !== undefined ? { description } : {}), anyOf: [inner, { type: "null" }] };
  }
  return out;
}

export function coreApiTools(tools: readonly ToolDefinition[]): Anthropic.Tool[] {
  let unions = 0;
  let weight = 0;
  return tools.map((t) => {
    const input_schema = toApiSchema(t.inputSchema) as Anthropic.Tool.InputSchema;
    const n = countUnions(input_schema);
    const w = grammarWeight(input_schema);
    const strict = strictSchemaProblems(input_schema).length === 0 && unions + n <= STRICT_UNION_BUDGET && weight + w <= STRICT_GRAMMAR_LIMIT;
    if (strict) {
      unions += n;
      weight += w;
    }
    return { name: t.name, description: t.coreDescription ?? t.description, input_schema, strict };
  });
}

function defaultClient(timeoutMs: number): ModelClient | null {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  return new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 0 }) as unknown as ModelClient;
}

/** The turn was stopped: the browser went away ("aborted") or the turn deadline passed ("deadline"). */
export class TurnStopped extends Error {
  constructor(readonly why: "aborted" | "deadline") {
    super(`turn stopped: ${why}`);
    this.name = "TurnStopped";
  }
}

function stopReason(signal: AbortSignal): "aborted" | "deadline" {
  return signal.reason === "deadline" ? "deadline" : "aborted";
}

/** Throws TurnStopped when the turn's signal has fired. */
function checkTurn(signal: AbortSignal): void {
  if (signal.aborted) throw new TurnStopped(stopReason(signal));
}

class ModelTimeout extends Error {
  constructor() {
    super("model call timed out");
    this.name = "ModelTimeout";
  }
}

export function retryableError(e: unknown): boolean {
  if (e instanceof ModelTimeout) return true;
  const status = (e as { status?: unknown })?.status;
  if (typeof status === "number") return status === 408 || status === 409 || status === 429 || status >= 500;
  const name = (e as { name?: unknown })?.name;
  return typeof name === "string" && (name.includes("Connection") || name.includes("Timeout"));
}

type CallOptions = { timeoutMs: number; retries: number; sleep: (ms: number) => Promise<void>; signal: AbortSignal };

/** Resolves when the turn's signal fires (never rejects); `off` removes the listener. */
function onStop(signal: AbortSignal): { stopped: Promise<void>; off: () => void } {
  let off = () => {};
  const stopped = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const fire = () => resolve();
    signal.addEventListener("abort", fire, { once: true });
    off = () => signal.removeEventListener("abort", fire);
  });
  return { stopped, off };
}

async function callModel(client: ModelClient, params: Anthropic.MessageStreamParams, o: CallOptions): Promise<Anthropic.Message> {
  for (let attempt = 0; ; attempt++) {
    // H1: no model call starts after the turn was stopped.
    checkTurn(o.signal);
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onStop(o.signal);
    try {
      const stream = client.messages.stream(params, { signal: ac.signal });
      const cancel = () => {
        ac.abort();
        try {
          stream.abort();
        } catch {
          /* already finished */
        }
      };
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          cancel();
          reject(new ModelTimeout());
        }, o.timeoutMs);
      });
      // A stop cancels the call in flight.
      const halted = stop.stopped.then((): never => {
        cancel();
        throw new TurnStopped(stopReason(o.signal));
      });
      return await Promise.race([stream.finalMessage(), timeout, halted]);
    } catch (e) {
      if (o.signal.aborted) throw new TurnStopped(stopReason(o.signal));
      if (attempt >= o.retries || !retryableError(e)) throw e;
      const pause = onStop(o.signal);
      try {
        await Promise.race([o.sleep(500 * 2 ** attempt), pause.stopped]);
      } finally {
        pause.off();
      }
    } finally {
      if (timer) clearTimeout(timer);
      stop.off();
    }
  }
}

export type Directives = { text: string; products: string[]; card: boolean; saves: string[] };

/** Splits ⟦products:a,b|card⟧ / ⟦save:id⟧ directives out of the answer (unknown directives are removed). */
export function parseDirectives(answer: string): Directives {
  let text = "";
  const products: string[] = [];
  const saves: string[] = [];
  let card = false;
  let i = 0;
  while (i < answer.length) {
    const open = answer.indexOf("⟦", i);
    if (open < 0) {
      text += answer.slice(i);
      break;
    }
    const close = answer.indexOf("⟧", open + 1);
    if (close < 0) {
      text += answer.slice(i, open);
      break;
    }
    text += answer.slice(i, open);
    const body = answer.slice(open + 1, close).trim();
    const colon = body.indexOf(":");
    const kind = colon >= 0 ? body.slice(0, colon).trim().toLowerCase() : body.toLowerCase();
    let args = colon >= 0 ? body.slice(colon + 1) : "";
    const bar = args.indexOf("|");
    if (bar >= 0) {
      if (args.slice(bar + 1).trim().toLowerCase() === "card") card = true;
      args = args.slice(0, bar);
    }
    const ids = args.split(",").map((x) => x.trim()).filter(Boolean);
    if (kind === "products") products.push(...ids);
    else if (kind === "save") saves.push(...ids);
    i = close + 1;
  }
  const clean = text.split("\n").map((l) => l.trimEnd()).join("\n");
  return { text: collapseBlankLines(clean).trim(), products: [...new Set(products)], card, saves: [...new Set(saves)] };
}

function collapseBlankLines(text: string): string {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() && !out.at(-1)?.trim()) continue;
    out.push(line);
  }
  return out.join("\n");
}

type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; iterations: number; toolCalls: number };

function addUsage(u: Usage, m: Anthropic.Message): void {
  u.inputTokens += m.usage?.input_tokens ?? 0;
  u.outputTokens += m.usage?.output_tokens ?? 0;
  u.cacheReadTokens += m.usage?.cache_read_input_tokens ?? 0;
  u.cacheWriteTokens += m.usage?.cache_creation_input_tokens ?? 0;
  u.iterations++;
}

function textOf(m: Anthropic.Message): string {
  return m.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** This turn's recorded state changes, replayed on a fresh state after a CAS conflict. */
type Change = { kind: "ops"; ops: ListOp[]; start: number; known: ReadonlySet<string> } | { kind: "patch"; patch: SessionPatch };

/** Review H2: the op behind each receipt of this turn, by opId (`${turnId}:${index}`). */
function opsById(turnId: string, changes: readonly Change[]): Map<string, ListOp> {
  const out = new Map<string, ListOp>();
  for (const c of changes) if (c.kind === "ops") c.ops.forEach((op, i) => out.set(`${turnId}:${c.start + i}`, op));
  return out;
}

function replay(base: StateV3, turnId: string, changes: readonly Change[]): { state: StateV3; receipts: ListReceipt[] } {
  let s = base;
  const receipts: ListReceipt[] = [];
  for (const c of changes) {
    if (c.kind === "patch") s = c.patch(s);
    else {
      const r = applyListOps(s, turnId, c.start, c.ops, (pid) => c.known.has(pid));
      s = r.state;
      receipts.push(...r.receipts);
    }
  }
  return { state: s, receipts };
}

// ---------------------------------------------------------------- engine

export function createCoreEngine(opts: CoreEngineOptions = {}): ChatEngine {
  return { id: "v2", run: (input) => runCoreTurn(input, opts) };
}

async function* runCoreTurn(input: EngineTurnInput, opts: CoreEngineOptions): AsyncGenerator<EngineEvent> {
  const clock = () => opts.now?.() ?? Date.now();
  const startedAt = clock();
  const log = opts.log ?? ((line: string) => console.info(line));
  // H1: one signal for the turn: the caller's abort (browser gone) or the turn deadline, whichever comes first.
  const turn = new AbortController();
  const fromCaller = () => turn.abort("aborted");
  if (input.signal?.aborted) fromCaller();
  else input.signal?.addEventListener("abort", fromCaller, { once: true });
  const deadline = setTimeout(() => turn.abort("deadline"), opts.deadlineMs ?? CORE_TURN_DEADLINE_MS);
  try {
    yield* coreTurn(input, opts, clock, startedAt, log, turn.signal);
  } catch (e) {
    if (e instanceof TurnStopped) {
      log(`[chat-v2-core] turn=stopped why=${e.why} committed=false ms=${clock() - startedAt}`);
      // Browser gone: nobody reads further events. Deadline: an honest answer; nothing was changed or saved.
      if (e.why === "deadline") {
        yield { type: "text_delta", text: TURN_DEADLINE_TEXT };
        yield { type: "done", mode: "fallback", contextProductIds: [], pipeline: "core" };
      }
      return;
    }
    log(`[chat-v2-core] turn=error kind=${(e as { name?: string })?.name ?? "unknown"}`);
    yield { type: "error", code: "server_error", message: "Pri obdelavi sporočila je prišlo do napake. Prosim, poskusi znova." };
  } finally {
    clearTimeout(deadline);
    input.signal?.removeEventListener("abort", fromCaller);
  }
}

const TOOL_STATUS: Record<string, string> = {
  search_products: "Iščem v katalogih …",
  get_product_details: "Preverjam izdelek …",
  list_ops: "Urejam seznam …",
  calculate: "Računam …",
  update_session: "Shranjujem nastavitve …",
};

async function* coreTurn(
  input: EngineTurnInput,
  opts: CoreEngineOptions,
  clock: () => number,
  startedAt: number,
  log: (line: string) => void,
  signal: AbortSignal,
): AsyncGenerator<EngineEvent> {
  const nowDate = input.now ?? new Date(clock());
  const asOf = isoDate(nowDate);
  const store = opts.sessionStore ?? defaultSessionStore();
  const baseRepo: CatalogRepository = opts.repository ?? getCatalogRepository();
  const repo = chatRepository(baseRepo);
  const model = opts.model ?? resolveModel();
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const callOpts: CallOptions = { timeoutMs, retries: opts.retries ?? 2, sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), signal };

  yield { type: "status", text: "Pregledujem kataloge …" };

  const read = readStateV3(await store.get(input.userId, input.conversationId));
  const notices: string[] = [];
  const modeInfo = await chatCatalogMode(repo, asOf).catch(() => null);
  const catalogMode = modeInfo?.mode ?? "current";
  const archive = modeInfo?.archive ?? null;

  // ---- working state, recorded changes, ledger
  let working: StateV3 = read.state;
  let opIndex = 0;
  const changes: Change[] = [];
  const receipts: ListReceipt[] = [];
  const handle: CoreStateHandle = {
    get: () => working,
    set: (next) => {
      working = next;
    },
    nextOpIndex: (count) => {
      const start = opIndex;
      opIndex += count;
      return start;
    },
  };
  const ledger = new FactLedger(asOf, [input.text]);
  if (working.constraints.budgetCents) ledger.add([{ kind: "total", ref: "session:budget", cents: working.constraints.budgetCents, label: "budget" }]);
  if (working.constraints.servings) ledger.add([{ kind: "count", ref: "session:servings", value: working.constraints.servings }]);
  const nameOf = async (pid: string) => {
    if (ledger.names.has(pid)) return;
    const p = await repo.getProduct(pid);
    if (p) ledger.addName(pid, p.name);
  };
  for (const l of working.basket?.lines ?? []) await nameOf(l.productId);
  for (const r of working.referents.shown) await nameOf(r.productId);

  // ---- tools
  const catalogTools = (opts.tools ?? createCatalogTools(baseRepo)).filter((t) => t.name !== "price_basket" && t.name !== "update_session");
  const listOps = createListOpsTool(handle, repo, (ops, start, known) => changes.push({ kind: "ops", ops, start, known }));
  const calc = createCalculateTool(handle, repo);
  const session = createCoreUpdateSessionTool(handle, input.text, (patch) => changes.push({ kind: "patch", patch }));
  const tools: ToolDefinition[] = [...catalogTools, listOps as ToolDefinition, calc as ToolDefinition, session as ToolDefinition];
  const byName = new Map(tools.map((t) => [t.name as string, t]));
  const ctx: ToolContext = { userId: input.userId, conversationId: input.conversationId, turnId: input.turnId, asOf, spPlus: input.spPlus, savedProductIds: input.savedProductIds };
  const calcs: CalcData[] = [];
  const evidence = new TurnEvidence();
  /** R1: one builder for every validation of the turn (the adversarial harness uses the same one). */
  const validateOptions = () =>
    buildValidateOptions({
      ledger,
      receipts,
      ops: opsById(input.turnId, changes),
      evidence,
      basketLines: (working.basket?.lines ?? []).filter((l) => l.status === "to_buy"),
      savedProductIds: input.savedProductIds,
      spPlus: input.spPlus,
    });
  const toolEvents: EngineEvent[] = [];
  /** Tool events are sent as soon as the tool ran (the browser drops them; the handler logs them). */
  const drainToolEvents = function* (): Generator<EngineEvent> {
    while (toolEvents.length) yield toolEvents.shift()!;
  };

  const runTool = async (name: string, raw: unknown): Promise<Record<string, unknown>> => {
    const t = byName.get(name);
    const t0 = clock();
    if (!t) return { ok: false, code: "not_found", message: `unknown tool ${name}` };
    const parsed = t.parse(raw);
    if (!parsed.ok) {
      toolEvents.push({ type: "tool", name: t.name, ok: false, ms: clock() - t0 });
      return { ok: false, code: "invalid_input", message: parsed.message };
    }
    const r = await Promise.resolve(t.run(raw, ctx)).catch(() => null);
    toolEvents.push({ type: "tool", name: t.name, ok: !!r?.ok, ms: clock() - t0 });
    if (!r) return { ok: false, code: "unavailable", message: "tool failed" };
    if (!r.ok) return { ok: false, code: r.code, message: r.message, ...(r.hint !== undefined ? { hint: r.hint } : {}) };
    const factIds = ledger.add(r.facts);
    evidence.observe(t.name, r.data);
    for (const pid of r.productIds) await nameOf(pid);
    if (t.name === "list_ops") receipts.push(...(r.data as { receipts: ListReceipt[] }).receipts);
    if (t.name === "calculate") calcs.push(r.data as CalcData);
    return {
      ok: true,
      as_of: r.asOf,
      ...(r.catalogMode ? { catalog_mode: r.catalogMode } : {}),
      data: r.data,
      facts: r.facts.map((f, i) => ({ id: factIds[i], ...f })),
    };
  };

  // ---- model loop
  const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0, toolCalls: 0 };
  const client = opts.client === undefined ? defaultClient(timeoutMs) : opts.client;
  let answer: string | null = null;
  let mode: "live" | "fallback" = "live";
  let repaired = false;
  let fallbackReason: FallbackReason = "not_configured";
  if (client) {
    const apiTools = coreApiTools(tools);
    const system: Anthropic.TextBlockParam[] = [{ type: "text", text: CORE_SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }];
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: coreUserMessage(input.text, input.history, stateSummary(working, ledger.names, input.spPlus), input.personalHints) }];
    const params = (choice: "auto" | "none"): Anthropic.MessageStreamParams => ({
      model,
      max_tokens: opts.maxTokens ?? 1500,
      system,
      tools: apiTools,
      tool_choice: { type: choice },
      messages,
    });
    try {
      const maxIterations = opts.maxIterations ?? 6;
      for (let iter = 0; iter <= maxIterations && answer === null; iter++) {
        // H1: a status per round, so a long turn visibly progresses.
        if (iter > 0) yield { type: "status", text: "Preverjam podatke …" };
        const msg = await callModel(client, params(iter < maxIterations ? "auto" : "none"), callOpts);
        addUsage(usage, msg);
        const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
        if (msg.stop_reason !== "tool_use" || !uses.length) {
          answer = textOf(msg);
          break;
        }
        messages.push({ role: "assistant", content: msg.content as Anthropic.ContentBlockParam[] });
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const u of uses) {
          // H1: no tool call (and so no list change) after a stop.
          checkTurn(signal);
          yield { type: "status", text: TOOL_STATUS[u.name] ?? "Preverjam podatke …" };
          usage.toolCalls++;
          const out = await runTool(u.name, u.input);
          yield* drainToolEvents();
          results.push({ type: "tool_result", tool_use_id: u.id, content: neutralizeData(JSON.stringify(out)), ...(out.ok ? {} : { is_error: true }) });
        }
        messages.push({ role: "user", content: results });
      }

      // ---- validation and one repair call
      if (answer !== null) {
        const first = parseDirectives(answer);
        const v1 = validateAnswer(first.text, validateOptions());
        if (v1.violations.length) {
          repaired = true;
          yield { type: "status", text: "Preverjam odgovor …" };
          messages.push({ role: "assistant", content: answer || "…" });
          messages.push({
            role: "user",
            content: `Odgovor vsebuje trditve, ki jih orodja v tem koraku ne podpirajo:\n${v1.violations.map((x) => `- »${x.sentence}« (${x.reason})`).join("\n")}\nNapiši odgovor znova: uporabi samo zneske, datume in spremembe seznama, ki so jih vrnila orodja; brez novih izračunov.`,
          });
          const msg = await callModel(client, params("none"), callOpts);
          addUsage(usage, msg);
          answer = textOf(msg);
        }
      }
    } catch (e) {
      if (e instanceof TurnStopped) throw e;
      log(`[chat-v2-core] model_error kind=${(e as { name?: string })?.name ?? "unknown"} status=${(e as { status?: number })?.status ?? "-"}`);
      answer = null;
      fallbackReason = e instanceof ModelTimeout || String((e as { name?: unknown })?.name ?? "").includes("Timeout") ? "timeout" : "unavailable";
    }
  }
  if (answer === null) mode = "fallback";

  // ---- degraded answer: no model answer and nothing changed or calculated this turn → answer from the catalog
  let degraded: DegradedAnswer | null = null;
  if (answer === null && !receipts.length && !calcs.length) {
    const search = async (raw: Record<string, unknown>): Promise<ToolResult<unknown> | null> => {
      const t = byName.get("search_products");
      if (!t) return null;
      checkTurn(signal);
      const t0 = clock();
      const r = t.parse(raw).ok ? await Promise.resolve(t.run(raw, ctx)).catch(() => null) : null;
      toolEvents.push({ type: "tool", name: t.name, ok: !!r?.ok, ms: clock() - t0 });
      if (r?.ok) {
        ledger.add(r.facts);
        evidence.observe(t.name, r.data);
        for (const pid of r.productIds) await nameOf(pid);
      }
      return r;
    };
    degraded = await degradedAnswer({
      text: input.text,
      reason: fallbackReason,
      asOf,
      archive: catalogMode === "archive",
      constraints: working.constraints,
      hasBasket: !!working.basket?.lines.length,
      search,
    });
  }

  // ---- final text
  const opById = opsById(input.turnId, changes);
  const finalOptions = validateOptions();
  const dir = parseDirectives(answer ?? "");
  let text = dir.text;
  let validation = validateAnswer(text, finalOptions);
  if (validation.violations.length) text = dropViolatingSentences(text, validation.violations);
  // H2: list changes are confirmed by the renderer from the receipts; the model's own (supported) claim sentences go.
  const beforeClaims = text;
  if (validation.claims.length) text = dropSentences(text, validation.claims);
  /** The model answered, but only with list-change claims: the confirmations replace it (not a fallback answer). */
  const claimsOnly = !!beforeClaims.trim() && !text.trim();
  const confirmations = receiptConfirmations(receipts, opById, ledger.names);
  const productOf = new Map([...ledger.offerOf].map(([pid, oid]) => [oid, pid]));
  const idsOf = (offerIds: readonly string[]) => offerIds.map((oid) => productOf.get(oid)).filter((pid): pid is string => !!pid);
  const shownIds = degraded ? idsOf(degraded.offerIds).slice(0, MAX_PRODUCTS) : dir.products.filter((pid) => ledger.offerOf.has(pid)).slice(0, MAX_PRODUCTS);
  /** Products the answer is about: the cards, or (an expired offer, no card) the offer the degraded text names. */
  const referentIds = shownIds.length || !degraded ? shownIds : idsOf(degraded.referentOfferIds).slice(0, MAX_PRODUCTS);
  const cardLayout = degraded ? degraded.card : dir.card;
  const saveIds = dir.saves.filter((pid) => ledger.names.has(pid));
  const saveNames = saveIds.map((pid) => ledger.names.get(pid) ?? pid);
  const render = (rs: readonly ListReceipt[]) => renderFallback({ receipts: rs, names: ledger.names, calcs, shownCount: shownIds.length, saveNames, ops: opById });
  if (degraded) {
    // Deterministic text over tool results: checked for the fact ids it rests on, never edited.
    text = degraded.text;
    validation = validateAnswer(text, finalOptions);
    // R6-09: a degraded text the validator rejects is not shown; the receipts-only render (cards stay) replaces it.
    if (validation.violations.length) {
      log(`[chat-v2-core] degraded_text_rejected violations=${validation.violations.length}`);
      text = render(receipts);
      validation = validateAnswer(text, finalOptions);
      // I-R6-3: the receipts-only render is the last resort; if it also fails, say so (counts only, no text).
      if (validation.violations.length) log(`[chat-v2-core] receipts_render_rejected violations=${validation.violations.length}`);
    }
  } else if (!text.trim()) {
    text = render(receipts);
    if (answer !== null && !claimsOnly) mode = "fallback";
  } else {
    if (confirmations.length) text = `${confirmations.join(" ")}\n\n${text}`;
    if (saveNames.length) text = `${text}\n\n${saveRequestedText(saveNames)}`;
  }
  if (answer === null) notices.push(FALLBACK_NOTICE[fallbackReason]);

  // ---- state updates that are not list ops
  const turnNo = (read.expectedV ?? 0) + 1;
  const shownRefs = referentIds.map((pid, i) => ({ ordinal: i + 1, productId: pid, offerId: ledger.offerOf.get(pid)!, turn: turnNo }));
  const retNotice = chatRetentionNotice(nowDate);
  const retainedCard = shownRefs.some((r) => retainedExpiredOffer(r.offerId, asOf));
  const showRetention = !!retNotice && !working.retentionNoticeShown && (retainedCard || catalogMode === "archive");
  if (showRetention) notices.push(retNotice!);
  const finish = (s: StateV3, rs: readonly ListReceipt[]): StateV3 => {
    let next: StateV3 = { ...s };
    if (shownRefs.length) next = { ...next, referents: { ...next.referents, shown: shownRefs, focusProductId: shownRefs[0].productId } };
    if (showRetention) next = { ...next, retentionNoticeShown: true };
    if (rs.length) next = { ...next, lastReceipts: [...rs] };
    return bounded(next);
  };

  // ---- commit (CAS, rebase on conflict)
  let committedReceipts: readonly ListReceipt[] = receipts;
  let expectedV = read.expectedV;
  let next = finish(working, receipts);
  let committed = false;
  let invalidState = false;
  // H1: a stopped turn commits nothing (checked before the reset delete and before every write attempt).
  checkTurn(signal);
  if (read.deleteFirst) {
    await store.delete(input.userId, input.conversationId).catch(() => undefined);
    expectedV = null;
  }
  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
    const toWrite = { ...next, v: (expectedV ?? 0) + 1 };
    if (!isValidState(toWrite)) {
      invalidState = true;
      break;
    }
    checkTurn(signal);
    const put = await store.put(input.userId, input.conversationId, toWrite, expectedV).catch(() => "conflict" as const);
    if (put === "ok") {
      committed = true;
      break;
    }
    const fresh = readStateV3(await store.get(input.userId, input.conversationId).catch(() => null));
    expectedV = fresh.expectedV;
    const base = fresh.reset ? { ...emptyStateV3(), v: fresh.state.v } : fresh.state;
    const r = replay(base, input.turnId, changes);
    next = finish(r.state, r.receipts);
    committedReceipts = r.receipts;
  }
  const receiptsChanged = JSON.stringify(committedReceipts) !== JSON.stringify(receipts);
  let actions: ChatAction[] = saveIds.map((productId) => ({ type: "save", productId }) as ChatAction);
  if (!committed) {
    // L4: an invalid state is our own fault, not "another window".
    text = changes.length ? (invalidState ? STATE_INVALID_TEXT : COMMIT_FAILED_TEXT) : text;
    if (changes.length) {
      committedReceipts = [];
      actions = [];
    }
    log(`[chat-v2-core] commit=failed changes=${changes.length} invalid=${invalidState}`);
  } else if (receiptsChanged) {
    text = render(committedReceipts);
    mode = "fallback";
  }
  // L4: the reset is announced once, as the first line of the answer. The done notice is not used for it: the chat UI
  // shows notices only as the tooltip of a fallback answer, so it would be invisible in a live turn and doubled in a
  // fallback one.
  if (read.reset) text = `${CORRUPT_STATE_NOTICE}

${text}`;

  // ---- emit
  yield* drainToolEvents();
  yield { type: "text_delta", text };
  if (shownIds.length) {
    const block: MessageBlock = { type: "products", offerIds: shownIds.map((pid) => ledger.offerOf.get(pid)!), ...(cardLayout ? { layout: "card" as const } : {}) } as MessageBlock;
    yield { type: "block", block };
  }
  for (const action of actions) yield { type: "action", action };
  for (const receipt of committedReceipts) yield { type: "receipt", receipt };

  const ms = clock() - startedAt;
  const engineUsage: EngineUsage = {
    model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    iterations: usage.iterations,
    toolCalls: usage.toolCalls,
    ms,
  };
  if (usage.iterations) engineUsage.costUsd = costUsd({ model, ...usage }, () => {});
  log(
    `[chat-v2-core] mode=${mode} model=${model} it=${usage.iterations} tools=${usage.toolCalls} in=${usage.inputTokens} out=${usage.outputTokens} receipts=${committedReceipts.length} violations=${validation.violations.length} repaired=${repaired} committed=${committed} ms=${ms} cost=$${(engineUsage.costUsd ?? 0).toFixed(5)}`,
  );
  const uniqueNotices = [...new Set(notices)];
  yield {
    type: "done",
    mode,
    ...(uniqueNotices.length ? { notice: uniqueNotices.join(" ") } : {}),
    contextProductIds: [...new Set([...referentIds, ...(next.basket?.lines ?? []).map((l) => l.productId)])],
    usage: engineUsage,
    catalogMode,
    ...(archive ? { archive } : {}),
    pipeline: "core",
    factIds: validation.factIds,
  };
}
