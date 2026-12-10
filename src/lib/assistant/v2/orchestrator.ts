/**
 * C1/C4 — the V2 tool loop. The model decides (which tools, what to say); tools own facts; the stream gate releases
 * text one validated sentence behind the model. Limits: maxIterations model calls, maxToolCalls tool calls and a
 * wall-clock deadline per turn. A sentence the validator rejects is removed (drop mode) and the model keeps going. Only
 * when that leaves no answer, or removes the price / discount the answer was about with no card showing it, are up to
 * two tool-free repair calls made; if they fail, the engine answers from a template ("rejected").
 *
 * The orchestrator never decides the fallback text itself — it reports *why* the live path ended (outcome) and the
 * engine renders the deterministic answer from its prefetch.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatAction, MessageBlock } from "@/lib/types";
import { isLongPrompt, type ModelTokens, type TokenCounts, type V2Budget, type V2Effort } from "./config";
import type { EngineEvent, ToolContext, ToolDefinition, ToolName, ToolResult } from "./contracts";
import type { FallbackReason } from "./fallback";
import { hideFuzzyNameGuesses } from "./guesses";
import type { TurnLedger } from "./ledger";
import { buildRepairInstruction, neutralize } from "./prompt";
import { addOverBudgetDifference, gatePerPerson } from "./perPersonGate";
import { StreamGate, type DroppedSentence, type GateResult } from "./stream";
import { countUnions, grammarWeight, STRICT_UNION_BUDGET, strictSchemaProblems } from "./tools/schema";

// ---------------------------------------------------------------- model client (the SDK, or a fake in tests)

export type ModelStream = AsyncIterable<Anthropic.RawMessageStreamEvent> & {
  finalMessage(): Promise<Anthropic.Message>;
  abort(): void;
};

/** The subset of the Anthropic SDK the orchestrator uses (`new Anthropic().messages.stream`). */
export type ModelClient = {
  messages: { stream(params: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }): ModelStream };
};

// ---------------------------------------------------------------- inputs / outputs

export type OrchestratorInput = {
  client: ModelClient;
  model: string;
  /** Model of the repair call (default: `model`; CHAT_V2_MODEL_ROUTING=selective repairs on Sonnet). */
  repairModel?: string;
  effort?: V2Effort;
  budget: V2Budget;
  tools: ToolDefinition[];
  toolCtx: ToolContext;
  ledger: TurnLedger;
  system: Anthropic.TextBlockParam[];
  messages: Anthropic.MessageParam[];
  /** The session list's to_buy lines (null = no list). Injected into every price_basket call as existing_lines. */
  existingLines?: ExistingLine[] | null;
  /** Turn start (ms, same clock as `now`). */
  startedAt: number;
  now?: () => number;
  /**
   * S9 A2-02: the caller's stop signal (the browser went away). Linked into every model call's own controller: an
   * abort cancels the HTTP stream in flight (usage already reported is still accounted) and no further model call
   * starts. The turn then ends like a deadline (fallback "timeout").
   */
  signal?: AbortSignal;
};

export type LoopUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  iterations: number;
  toolCalls: number;
  /** The part of the counts above from calls whose prompt was on the long rate card (config isLongPrompt). */
  longPrompt?: TokenCounts;
  /** The same counts split by the model that made each call. */
  byModel?: Record<string, ModelTokens>;
};

/**
 * How a repair call ended. Only `ok` counts as an answer: a repair that was cut off (`max_tokens`), released
 * nothing (`empty`), refused, broke the rules again (`violation`) or failed (`error`) is discarded unseen and the turn
 * degrades to the deterministic answer.
 */
export type RepairOutcome = "ok" | "violation" | "max_tokens" | "empty" | "refusal" | "error";

export type OrchestratorTrace = {
  stopReasons: string[];
  repaired: boolean;
  /** Repair calls made (0–2); `repairOutcome` is the last one's. */
  repairs?: number;
  repairOutcome?: RepairOutcome;
  refusal: boolean;
  truncated: boolean;
  dropped: string[];
  violations: string[];
  /** The start of each sentence the validator stopped (for debugging attribution; no secrets, catalog text only). */
  violatingSentences: string[];
  toolErrors: string[];
  /** The model's tool calls in order: name, the input it sent, and whether the tool answered ok. */
  toolInputs: { name: string; input: unknown; ok: boolean }[];
};

export type OrchestratorOutcome = {
  /** live = the model answered (possibly after a repair); otherwise the engine must degrade with `reason`. */
  status: "live" | "fallback";
  reason?: FallbackReason;
  /** Everything released to the client (text without directives). */
  released: string;
  blocks: MessageBlock[];
  actions: ChatAction[];
  shown: { productId: string; offerId: string }[];
  usage: LoopUsage;
  /** Diagnostics (evals / logs): stop reasons, repair, refusal, truncation, dropped directives. */
  trace: OrchestratorTrace;
  /** search_products queries the model ran, with the result ids in rank order (the engine pages "pokaži še druge"). */
  searches: { query: string; offset: number; productIds: string[] }[];
  /** Lines of every successful price_basket call (the engine keeps the last as the session basket). */
  baskets: { productId: string; packs: number }[][];
};

/** {product_id, packs} lines of a price_basket result (defensive: the data shape is the tool's). */
export function basketLines(data: unknown): { productId: string; packs: number }[] {
  const lines = (data as { lines?: unknown } | null)?.lines;
  if (!Array.isArray(lines)) return [];
  const out: { productId: string; packs: number }[] = [];
  for (const l of lines) {
    const x = l as { product_id?: unknown; packs?: unknown };
    if (typeof x.product_id === "string" && typeof x.packs === "number" && x.packs > 0) out.push({ productId: x.product_id, packs: x.packs });
  }
  return out;
}

/**
 * The reference of find_alternatives ("cenejše od X", "podobno kot X") is what the user already has in mind, not an
 * answer: it stays a known product (its price may be quoted to explain the comparison) but never becomes a card.
 */
export function hideAlternativesReference(tool: string, result: ToolResult<unknown>, ledger: TurnLedger): void {
  // In a comparison the reference is one of the products the user asked to compare: it is an answer.
  if (tool !== "find_alternatives" || !result.ok || ledger.comparison) return;
  const ref = (result.data as { reference?: { product_id?: unknown } } | null)?.reference?.product_id;
  if (typeof ref === "string" && ref) ledger.setDisplayPolicy({ excludeProductIds: [ref] });
}

export const REFUSAL_TEXT = "Pri tem ti žal ne morem pomagati. Z veseljem pa ti pomagam z izdelki, cenami in akcijami iz katalogov SPAR.";

/** Repair calls per turn (the second only with this much of the deadline left). */
const MAX_REPAIRS = 2;
const SECOND_REPAIR_MIN_MS = 3000;

class DeadlineError extends Error {
  constructor() {
    super("deadline");
  }
}

// ---------------------------------------------------------------- helpers

/** API limit: strict tools together may declare at most this many union-typed (nullable / anyOf) parameters. */
export const STRICT_UNION_LIMIT = STRICT_UNION_BUDGET;

/**
 * API limit on the compiled grammar of all strict tools of one request (400 "compiled grammar is too large" above it),
 * in grammarWeight units. Measured live: catalog tools at 36 plus update_session at 47 passed with about one integer
 * property to spare, so 83 is the largest set known to compile.
 */
export const STRICT_GRAMMAR_LIMIT = 83;

/**
 * Strict tool use is enabled per tool in list order (catalog tools first) while both the running union count stays
 * within STRICT_UNION_LIMIT and the running grammar weight within STRICT_GRAMMAR_LIMIT; later tools go non-strict, so a
 * schema that grows degrades update_session to non-strict instead of failing every request with a 400. Every tool still validates its own input (zod), so non-strict only
 * loses grammar-constrained sampling, not safety.
 */
/** Words of a sentence for the repeat check (folded, 3+ letters). */
function repeatWords(s: string): string[] {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[a-z]{3,}/g) ?? [];
}

/**
 * R7-5f: a repair continues an answer whose opening was already released (»Ne vidim, na kateri izdelek misliš.«);
 * its own first sentences that say the same again (»Ne vem še, na kateri izdelek misliš.«) are dropped. A sentence
 * repeats a released one when at least 3 of its words, and 3 in 4 of them, are in that released sentence. Prices and
 * names are never added here, only a repeat removed.
 */
export function dropRepeatedOpening(releasedText: string, text: string): string {
  const said = releasedText.split(/(?<=[.!?])\s+/).map((s) => new Set(repeatWords(s))).filter((w) => w.size > 0);
  if (!said.length) return text;
  let rest = text;
  for (;;) {
    const m = /^\s*[^.!?]*[.!?]+(?=\s|$)/.exec(rest);
    if (!m) return rest;
    const words = repeatWords(m[0]);
    const repeat = words.length >= 3 && said.some((w) => words.filter((x) => w.has(x)).length >= Math.max(3, Math.ceil(words.length * 0.75)));
    if (!repeat) return rest;
    rest = rest.slice(m[0].length).replace(/^\s+/, "");
  }
}

export function toApiTools(tools: ToolDefinition[]): Anthropic.Tool[] {
  let unions = 0;
  let weight = 0;
  return tools.map((t) => {
    const input_schema = toApiSchema(t.inputSchema) as Anthropic.Tool.InputSchema;
    const n = countUnions(input_schema);
    const w = grammarWeight(input_schema);
    // Strict only when the schema is strict-compatible and both shared budgets (unions, grammar size) last.
    const strict = strictSchemaProblems(input_schema).length === 0 && unions + n <= STRICT_UNION_LIMIT && weight + w <= STRICT_GRAMMAR_LIMIT;
    if (strict) {
      unions += n;
      weight += w;
    }
    return { name: t.name, description: t.description, input_schema, strict };
  });
}

export { countUnions };

/**
 * The API rejects `{type: ["string","null"], enum: [...]}` ("Enum value does not match declared type") but accepts
 * the equivalent `anyOf: [{type:"string", enum}, {type:"null"}]`. Rewrites every such node, recursively; everything
 * else is copied unchanged.
 */
export function toApiSchema(schema: unknown): unknown {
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

/** Copy of the messages with one extra cache breakpoint on the last block of the last message (loop iterations). */
function withLoopBreakpoint(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (!messages.length) return messages;
  const out = messages.slice();
  const last = out[out.length - 1];
  if (typeof last.content === "string") {
    out[out.length - 1] = { ...last, content: [{ type: "text", text: last.content, cache_control: { type: "ephemeral" } }] };
    return out;
  }
  const content = last.content.slice();
  const i = content.length - 1;
  const b = content[i];
  if (b && (b.type === "text" || b.type === "tool_result")) content[i] = { ...b, cache_control: { type: "ephemeral" } } as typeof b;
  out[out.length - 1] = { ...last, content };
  return out;
}

/** Diagnostics (SPARKO_V2_LOG_RAW=1): what one model call returned, block by block, before the gate. */
export function rawSummary(message: Anthropic.Message): string {
  const parts = message.content.map((b) => {
    if (b.type === "text") return `text=${JSON.stringify(b.text)}`;
    if (b.type === "thinking") return `thinking(${b.thinking.length} chars)`;
    if (b.type === "redacted_thinking") return "redacted_thinking";
    if (b.type === "tool_use") return `tool_use=${b.name}`;
    return b.type;
  });
  return `stop=${message.stop_reason} out=${message.usage.output_tokens} [${parts.join(" | ")}]`;
}

/** Dates (YYYY-MM-DD) anywhere in a tool error hint — e.g. next_catalog.valid_from — become ledger facts. */
function hintDates(hint: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || hint === null || hint === undefined) return out;
  if (typeof hint === "string") {
    if (/^\d{4}-\d{2}-\d{2}$/.test(hint)) out.push(hint);
  } else if (Array.isArray(hint)) {
    for (const v of hint.slice(0, 20)) hintDates(v, out, depth + 1);
  } else if (typeof hint === "object") {
    for (const v of Object.values(hint as Record<string, unknown>)) hintDates(v, out, depth + 1);
  }
  return out;
}

/** What the model sees for a tool result: the data, not the ledger facts (those stay server-side). */
export function toolResultContent(r: ToolResult<unknown>, ledger?: TurnLedger): string {
  // Archive mode (no catalog valid today): every price in the data is from an expired catalog; the model must say so.
  const archive = r.catalogMode === "archive" ? (r.archive ?? ledger?.archive ?? null) : ledger?.catalogMode === "archive" ? ledger.archive : null;
  const mode = archive ? { catalog_mode: "archive", archive: { valid_from: archive.validFrom, valid_to: archive.validTo } } : {};
  const body = r.ok ? { ok: true, as_of: r.asOf, ...mode, data: r.data } : { ok: false, as_of: r.asOf, ...mode, code: r.code, message: r.message, hint: r.hint ?? null };
  // Catalog text is untrusted: it must not carry answer directives (⟦save:…⟧) or open/close the context block.
  return neutralize(JSON.stringify(body));
}

/** Short progress line for the client while tools run (no numbers, no claims). */
const TOOL_STATUS: Partial<Record<ToolName, string>> = {
  search_products: "Iščem v katalogih …",
  get_product_details: "Preverjam podrobnosti izdelka …",
  get_active_offers: "Pregledujem akcije …",
  compare_products: "Primerjam izdelke …",
  find_alternatives: "Iščem cenejše možnosti …",
  price_basket: "Seštevam košarico …",
  get_catalog_location: "Iščem stran v katalogu …",
  find_recipes: "Iščem recepte …",
};

export function toolStatus(names: string[]): string | null {
  for (const n of names) {
    const t = TOOL_STATUS[n as ToolName];
    if (t) return t;
  }
  return null;
}

/** A category the model sends for "every category" ("vse", "all", "akcije", "deals"): the tool's no-category input. */
const ALL_CATEGORIES_RE = /^(?:vse(?:\s+kategorije)?|vsi|vsa|all(?:\s+categories)?|any|every\p{L}*|none|null|[*-]|akcij\p{L}*|popust\p{L}*|ponudb\p{L}*|deals?|offers?|discounts?|sales?|on\s+sale)$/iu;

/** get_active_offers with a generic "all" category word would fail as an unknown category: it means no category. */
export function allCategories(name: string, value: unknown): unknown {
  if (name !== "get_active_offers" || !value || typeof value !== "object") return value;
  const v = value as Record<string, unknown>;
  if (typeof v.category !== "string") return value;
  // The model sometimes sends an empty string with its quotes (`"\"\""`): strip quotes before deciding.
  const word = v.category.trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  return word === "" || ALL_CATEGORIES_RE.test(word) ? { ...v, category: null } : value;
}

export type ExistingLine = { product_id: string; packs: number };

/** The session list's to_buy lines as price_basket existing_lines; null when there is no list or it has none. */
export function existingLinesOf(basket: { lines: readonly { productId: string; packs: number; status: string }[] } | null | undefined): ExistingLine[] | null {
  const lines = (basket?.lines ?? []).filter((l) => l.status === "to_buy").map((l) => ({ product_id: l.productId, packs: l.packs }));
  return lines.length ? lines : null;
}

/**
 * price_basket: existing_lines always come from the session list, never from the model (a model value is replaced,
 * or cleared when there is no list, so the tool reports no_existing_basket instead of pricing an invented list).
 */
export function basketInput(name: string, value: unknown, existing: readonly ExistingLine[] | null | undefined): unknown {
  if (name !== "price_basket" || !value || typeof value !== "object") return value;
  const v = value as Record<string, unknown>;
  const lines = existing?.length ? existing.map((l) => ({ product_id: l.product_id, packs: l.packs })) : null;
  if (lines === null && (v.existing_lines === undefined || v.existing_lines === null)) return value;
  return { ...v, existing_lines: lines };
}

/**
 * Archive mode: nothing is valid today, so a lookup restricted to valid offers can only fail. Tools that can include
 * expired offers are asked to (the result rows are archive offers, presented with the archive notice).
 */
export function archiveInput(name: string, value: unknown, ledger: TurnLedger): unknown {
  value = allCategories(name, value);
  if (ledger.catalogMode !== "archive" || !value || typeof value !== "object") return value;
  if (name !== "search_products" && name !== "get_product_details") return value;
  const v = value as Record<string, unknown>;
  return "include_expired" in v && v.include_expired !== true ? { ...v, include_expired: true } : value;
}

async function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- the loop

type CallResult = { message: Anthropic.Message | null; violation?: GateResult["violation"]; aborted: boolean };

export async function* runOrchestrator(input: OrchestratorInput): AsyncGenerator<EngineEvent, OrchestratorOutcome> {
  const now = input.now ?? Date.now;
  const { budget, ledger } = input;
  const usage: LoopUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 0, toolCalls: 0 };
  const trace: OrchestratorTrace = { stopReasons: [], repaired: false, refusal: false, truncated: false, dropped: [], violations: [], violatingSentences: [], toolErrors: [], toolInputs: [] };
  const searches: OrchestratorOutcome["searches"] = [];
  const baskets: OrchestratorOutcome["baskets"] = [];
  const gates: StreamGate[] = [];
  const toolsByName = new Map(input.tools.map((t) => [t.name as string, t]));
  const apiTools = toApiTools(input.tools);
  const messages = input.messages.slice();

  const released = () => gates.map((g) => g.released).join("");
  const outcome = (status: "live" | "fallback", reason?: FallbackReason): OrchestratorOutcome => {
    for (const g of gates) trace.dropped.push(...g.dropped);
    return {
      status,
      reason,
      released: released(),
      blocks: gates.flatMap((g) => g.blocks),
      actions: gates.flatMap((g) => g.actions),
      shown: gates.flatMap((g) => g.shown).filter((s, i, a) => a.findIndex((x) => x.productId === s.productId) === i),
      usage,
      trace,
      searches,
      baskets,
    };
  };
  const remainingMs = () => input.startedAt + budget.deadlineMs - now();

  /** Trace the sentences a gate removed (`prefix` marks those of a repair call). */
  const record = (bad: DroppedSentence[], prefix?: string) => {
    for (const b of bad) {
      trace.violations.push(...b.violations.map((v) => `${prefix ? `${prefix} ` : ""}${v.raw} (${v.reason})`));
      trace.violatingSentences.push(`${prefix ? `${prefix}: ` : ""}${b.sentence.trim().slice(0, 160)}`);
    }
  };

  /** Translate gate output into engine events. */
  function* emit(r: GateResult): Generator<EngineEvent> {
    for (const o of r.out) {
      if (o.type === "text") yield { type: "text_delta", text: o.text };
      else if (o.type === "block") yield { type: "block", block: o.block };
      else yield { type: "action", action: o.action };
    }
  }

  /** End of the model text: every gate resolves its queued action claims (a claim with no directive is never released). */
  function* closeGates(): Generator<EngineEvent> {
    for (const g of gates) yield* emit(g.end({ listChanged: baskets.length > 0 }));
  }

  /**
   * One streamed model call through `gate`. Stops (aborts the HTTP stream) on the first violating sentence.
   * Usage is read from the stream events so an aborted call is still accounted for.
   */
  async function* call(params: Anthropic.MessageStreamParams, gate: StreamGate): AsyncGenerator<EngineEvent, CallResult> {
    const ms = remainingMs();
    if (ms <= 0 || input.signal?.aborted) throw new DeadlineError();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const onStop = () => controller.abort();
    input.signal?.addEventListener("abort", onStop, { once: true });
    const stream = input.client.messages.stream(params, { signal: controller.signal });
    let start: Anthropic.Usage | null = null;
    let out = 0;
    let inputDelta: number | null = null;
    let cacheReadDelta: number | null = null;
    let cacheWriteDelta: number | null = null;
    let textBlocks = 0;
    let violation: GateResult["violation"];
    const account = () => {
      const c: TokenCounts = {
        inputTokens: inputDelta ?? start?.input_tokens ?? 0,
        cacheReadTokens: cacheReadDelta ?? start?.cache_read_input_tokens ?? 0,
        cacheWriteTokens: cacheWriteDelta ?? start?.cache_creation_input_tokens ?? 0,
        outputTokens: out,
      };
      usage.inputTokens += c.inputTokens;
      usage.cacheReadTokens += c.cacheReadTokens;
      usage.cacheWriteTokens += c.cacheWriteTokens;
      usage.outputTokens += c.outputTokens;
      const add = (to: TokenCounts) => {
        to.inputTokens += c.inputTokens;
        to.cacheReadTokens += c.cacheReadTokens;
        to.cacheWriteTokens += c.cacheWriteTokens;
        to.outputTokens += c.outputTokens;
      };
      const per = ((usage.byModel ??= {})[params.model] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
      add(per);
      if (isLongPrompt(c)) {
        add((usage.longPrompt ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }));
        add((per.longPrompt ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }));
      }
    };
    try {
      for await (const ev of stream) {
        if (ev.type === "message_start") {
          start = ev.message.usage;
          out = ev.message.usage.output_tokens ?? 0;
        } else if (ev.type === "message_delta") {
          out = Math.max(out, ev.usage.output_tokens ?? 0);
          if (ev.usage.input_tokens != null) inputDelta = ev.usage.input_tokens;
          if (ev.usage.cache_read_input_tokens != null) cacheReadDelta = ev.usage.cache_read_input_tokens;
          if (ev.usage.cache_creation_input_tokens != null) cacheWriteDelta = ev.usage.cache_creation_input_tokens;
        } else if (ev.type === "content_block_start" && ev.content_block.type === "text") {
          // Separate consecutive text blocks (e.g. text before and after a tool call) by a paragraph break.
          if (textBlocks++ > 0 || released()) {
            const r = gate.push("\n\n");
            yield* emit(r);
          }
        } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          const r = gate.push(ev.delta.text);
          yield* emit(r);
          if (r.violation) {
            violation = r.violation;
            break;
          }
        } else if (ev.type === "content_block_stop") {
          const r = gate.endBlock();
          yield* emit(r);
          if (r.violation) {
            violation = r.violation;
            break;
          }
        }
      }
      if (violation) {
        stream.abort();
        account();
        return { message: null, violation, aborted: true };
      }
      const message = await stream.finalMessage();
      if (process.env.SPARKO_V2_LOG_RAW === "1" && process.env.NODE_ENV !== "production" && process.env.VERCEL_ENV !== "production") console.info(`[chat-v2 raw] ${rawSummary(message)}`);
      const r = gate.endBlock();
      yield* emit(r);
      account();
      if (r.violation) return { message, violation: r.violation, aborted: false };
      return { message, aborted: false };
    } catch (e) {
      account();
      if (controller.signal.aborted) throw new DeadlineError();
      throw e;
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onStop);
    }
  }

  const baseParams = (iteration: number, toolChoice: Anthropic.ToolChoice, maxTokens: number): Anthropic.MessageStreamParams => {
    const p: Anthropic.MessageStreamParams = {
      model: input.model,
      max_tokens: maxTokens,
      system: input.system,
      tools: apiTools,
      tool_choice: toolChoice,
      messages: iteration > 0 ? withLoopBreakpoint(messages) : messages,
    };
    if (input.effort) (p as Anthropic.MessageStreamParams & { output_config?: Anthropic.OutputConfig }).output_config = { effort: input.effort };
    return p;
  };

  /**
   * One repair call: tool-free continuation with the ledger digest and every removed sentence. Its output is held back
   * and released only when the call ended normally (end_turn / stop_sequence) with text or a card left after the gate
   * dropped any new violation; otherwise it is dropped unseen (a cut-off or empty repair never passes as an answer).
   */
  async function* repair(bad: DroppedSentence[]): AsyncGenerator<EngineEvent, boolean> {
    trace.repaired = true;
    trace.repairs = (trace.repairs ?? 0) + 1;
    const instruction = buildRepairInstruction(
      ledger.digest(),
      released(),
      bad.map((b) => b.sentence.trim()).join(" / "),
      [...new Set(bad.flatMap((b) => b.violations.map((v) => `${v.raw}: ${v.reason}`)))],
      ledger.allowedValues(),
      bad.some((b) => b.violations.some((v) => v.kind === "currentness")) ? ledger.archive : null,
      // Retention policy, current mode: a removed sentence called an expired retained price current.
      !ledger.archive && bad.some((b) => b.violations.some((v) => v.kind === "currentness")),
    );
    const last = messages[messages.length - 1];
    const repaired: Anthropic.MessageParam[] = messages.slice(0, -1);
    const lastContent: Anthropic.ContentBlockParam[] = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content.slice();
    lastContent.push({ type: "text", text: instruction });
    repaired.push({ role: last.role, content: lastContent });
    const params = baseParams(0, { type: "none" }, budget.repairMaxTokens);
    params.messages = repaired;
    if (input.repairModel) params.model = input.repairModel;
    // The repair only rewrites a few sentences from the digest: low effort keeps adaptive thinking (which counts toward
    // max_tokens) from eating the budget and cutting the repair off (seen as repair:max_tokens → fallback).
    (params as Anthropic.MessageStreamParams & { output_config?: Anthropic.OutputConfig }).output_config = { effort: "low" };
    const gate = new StreamGate(ledger, { drop: true });
    gates.push(gate);
    const held: EngineEvent[] = [];
    const gen = call(params, gate);
    let r: CallResult;
    try {
      for (;;) {
        const step = await gen.next();
        if (step.done) {
          r = step.value;
          break;
        }
        held.push(step.value);
      }
    } catch (e) {
      trace.repairOutcome = "error";
      gates.splice(gates.indexOf(gate), 1);
      throw e;
    }
    for (const ev of emit(gate.end({ listChanged: baskets.length > 0 }))) held.push(ev);
    const stop = r.message?.stop_reason ?? (r.violation ? "aborted" : "?");
    trace.stopReasons.push(`repair:${stop}`);
    record(gate.violations, "repair");
    bad.push(...gate.violations); // a second repair is told about these too
    const empty = !gate.released.trim() && gate.blocks.length === 0;
    let result: RepairOutcome;
    if (stop === "max_tokens" || stop === "model_context_window_exceeded") result = "max_tokens";
    else if (stop === "refusal") result = "refusal";
    else if (empty) result = gate.violations.length ? "violation" : "empty";
    else result = "ok";
    trace.repairOutcome = result;
    if (result !== "ok") {
      gates.splice(gates.indexOf(gate), 1);
      return false;
    }
    // The repair's first sentences that repeat the released opening are dropped (R7-5f).
    let opening = true;
    const before = released().slice(0, released().length - gate.released.length);
    for (const ev of held) {
      if (opening && ev.type === "text_delta") {
        const text = dropRepeatedOpening(before, ev.text);
        if (!text.trim()) continue;
        opening = false;
        yield text === ev.text ? ev : { ...ev, text };
        continue;
      }
      if (ev.type !== "text_delta") opening = false;
      yield ev;
    }
    return true;
  }

  const hasAnswer = (): boolean => !!released().trim() || gates.some((g) => g.blocks.length > 0);

  type LoopEnd = { status: "live" | "fallback"; reason?: FallbackReason; final?: boolean };

  /** The tool loop. Its gates run in drop mode: a violating sentence is removed and the model keeps streaming. */
  async function* loop(): AsyncGenerator<EngineEvent, LoopEnd> {
    let gate = new StreamGate(ledger, { drop: true });
    gates.push(gate);
    for (let iteration = 0; iteration < budget.maxIterations; iteration++) {
      const lastIteration = iteration === budget.maxIterations - 1 || usage.toolCalls >= budget.maxToolCalls;
      usage.iterations++;
      const r = yield* call(baseParams(iteration, lastIteration ? { type: "none" } : { type: "auto" }, budget.maxTokens), gate);
      const msg = r.message!;
      const stop = msg.stop_reason ?? "end_turn";
      trace.stopReasons.push(stop);

      if (stop === "refusal") {
        trace.refusal = true;
        yield* closeGates();
        if (!released().trim()) {
          gate = new StreamGate(ledger);
          gates.push(gate);
          yield* emit(gate.push(REFUSAL_TEXT));
          yield* emit(gate.end());
        }
        return { status: "live", final: true };
      }

      if (stop === "max_tokens" || stop === "model_context_window_exceeded") {
        trace.truncated = true;
        yield* closeGates();
        // The released part is valid; an empty answer degrades to the deterministic path.
        return hasAnswer() ? { status: "live", final: true } : { status: "fallback", reason: "unavailable", final: true };
      }

      if (stop === "pause_turn") {
        messages.push({ role: "assistant", content: msg.content as Anthropic.ContentBlockParam[] });
        continue;
      }

      if (stop !== "tool_use") {
        yield* closeGates();
        return hasAnswer() ? { status: "live" } : { status: "fallback", reason: "unavailable" }; // end_turn / stop_sequence
      }

      // ---- tool calls
      const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      messages.push({ role: "assistant", content: msg.content as Anthropic.ContentBlockParam[] });
      const allowance = Math.max(0, budget.maxToolCalls - usage.toolCalls);
      const status = toolStatus(uses.slice(0, allowance).map((u) => u.name));
      if (status) yield { type: "status", text: status };
      const results = await Promise.all(
        uses.map(async (u, i): Promise<{ use: Anthropic.ToolUseBlock; result: ToolResult<unknown>; ms: number; ran: boolean }> => {
          const t0 = now();
          if (i >= allowance) {
            return { use: u, ran: false, ms: 0, result: { ok: false, asOf: input.toolCtx.asOf, code: "conflict", message: "Omejitev klicev orodij v tej potezi je dosežena; odgovori s tem, kar že imaš." } };
          }
          const tool = toolsByName.get(u.name);
          if (!tool) return { use: u, ran: true, ms: 0, result: { ok: false, asOf: input.toolCtx.asOf, code: "invalid_input", message: `Neznano orodje ${u.name}.` } };
          const parsed = tool.parse(u.input);
          if (!parsed.ok) return { use: u, ran: true, ms: now() - t0, result: { ok: false, asOf: input.toolCtx.asOf, code: "invalid_input", message: parsed.message } };
          const timeout = Math.max(1, Math.min(budget.toolTimeoutMs, remainingMs()));
          // run() gets the validated raw input, never parse()'s output: a tool parses its input itself, and a zod
          // default is not always valid input (get_active_offers turned a missing scope into "auto", which its own
          // schema rejects, so every call without a scope failed as invalid_input).
          const result = await withTimeout<ToolResult<unknown>>(
            Promise.resolve()
              .then(() => tool.run(basketInput(u.name, archiveInput(u.name, u.input, ledger), input.existingLines), input.toolCtx))
              .catch((e: unknown) => ({ ok: false as const, asOf: input.toolCtx.asOf, code: "unavailable" as const, message: e instanceof Error ? e.message : "Napaka orodja." })),
            timeout,
            () => ({ ok: false, asOf: input.toolCtx.asOf, code: "timeout", message: "Orodje se ni odzvalo pravočasno." }),
          );
          if (u.name === "search_products" && result.ok && parsed.value && typeof parsed.value === "object") {
            const v = parsed.value as { query?: unknown; offset?: unknown };
            if (typeof v.query === "string") searches.push({ query: v.query, offset: typeof v.offset === "number" ? v.offset : 0, productIds: result.productIds });
          }
          if (u.name === "price_basket" && result.ok) {
            const lines = basketLines(result.data);
            if (lines.length) baskets.push(lines);
          }
          return { use: u, ran: true, ms: now() - t0, result };
        }),
      );
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      for (const { use, result: raw, ms, ran } of results) {
        const result = addOverBudgetDifference(use.name, gatePerPerson(use.name, raw, ledger.statedCounts()));
        if (ran) usage.toolCalls++;
        trace.toolInputs.push({ name: use.name, input: use.input, ok: result.ok });
        if (result.ok) {
          ledger.addResult(result);
          hideAlternativesReference(use.name, result, ledger);
          hideFuzzyNameGuesses(use.name, result, ledger);
        } else {
          if (result.catalogMode === "archive" && result.archive) ledger.setArchive(result.archive);
          trace.toolErrors.push(`${use.name}:${result.code}`);
          const dates = hintDates(result.hint);
          if (dates.length) ledger.addFacts(dates.map((iso, i) => ({ kind: "date" as const, ref: `hint.${use.name}.${i}`, iso, label: "valid_from" as const })));
        }
        if (ran) yield { type: "tool", name: use.name as ToolName, ok: result.ok, ms };
        toolResults.push({ type: "tool_result", tool_use_id: use.id, content: toolResultContent(result, ledger), ...(result.ok ? {} : { is_error: true }) });
      }
      messages.push({ role: "user", content: toolResults });
    }
    // Ran out of iterations while the model still wanted tools.
    yield* closeGates();
    return hasAnswer() ? { status: "live" } : { status: "fallback", reason: "timeout", final: true };
  }

  try {
    const end = yield* loop();
    const bad = gates.flatMap((g) => g.violations);
    record(bad);
    if (!bad.length || end.final) return outcome(end.status, end.reason);
    // Sentences were removed. A substantive answer stands without them; a repair only patches an answer that is now
    // empty, or one that lost the price / discount it was about while no card shows it.
    // S6: a sentence removed for glitch tokens that carried an amount counts as a lost figure too.
    const lostFigure = bad.some(
      (b) => b.violations.some((v) => v.kind === "money" || v.kind === "percent") || (b.violations.some((v) => v.kind === "language") && /\d\s*(?:€|eur|%)/iu.test(b.sentence)),
    );
    const needsPatch = !hasAnswer() || (lostFigure && !gates.some((g) => g.blocks.length > 0));
    if (!needsPatch) return outcome("live");
    const all = bad.slice();
    for (let attempt = 0; attempt < MAX_REPAIRS; attempt++) {
      if (attempt > 0 && remainingMs() < SECOND_REPAIR_MIN_MS) break;
      let ok: boolean;
      try {
        ok = yield* repair(all);
      } catch (e) {
        if (e instanceof DeadlineError) break;
        throw e;
      }
      // Only a repair that ended normally with content is an answer (see `repair`).
      if (ok && hasAnswer()) return outcome("live");
      if (trace.repairOutcome !== "violation" && trace.repairOutcome !== "empty") break; // cut off / refused: no retry
    }
    return outcome("fallback", "rejected");
  } catch (e) {
    if (e instanceof DeadlineError) return outcome("fallback", "timeout");
    // Name, HTTP status and the start of the message (API errors carry no secrets; the key is never in the message).
    const status = (e as { status?: unknown } | null)?.status;
    const msg = e instanceof Error ? e.message.replace(/sk-ant-[\w-]+/g, "[key]").slice(0, 200) : "";
    trace.toolErrors.push(`model:${e instanceof Error ? e.name : "error"}${typeof status === "number" ? `:${status}` : ""}${msg ? `:${msg}` : ""}`);
    return outcome("fallback", "unavailable");
  }
}
