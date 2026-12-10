/**
 * SPARko chat benchmark runner.
 *
 *   npx tsx evals/run.ts --engine v1 --set dev                       # deterministic V1 (no key, free)
 *   SPARKO_PAID_API=1 npx tsx evals/run.ts --engine v1 --set dev --live --budget-usd 3 # V1 with the configured AI_MODEL
 *   SPARKO_PAID_API=1 npx tsx evals/run.ts --engine v2 --set dev --live --budget-usd 1 # V2
 *   SPARKO_PAID_API=1 npx tsx evals/run.ts --engine v2 --live --budget-usd 2 --sample 60 --tags archive,expired --repeat 2
 *   npx tsx evals/run.ts --engine v2 --cases <file.json> ...          # external case file (e.g. the private holdout)
 *
 * S9 A5-02: --live and --judge spend money, so both need SPARKO_PAID_API=1 AND an explicit --budget-usd (openPaidGate,
 * evals/v2/paid.ts), checked before any SDK client is built. No .env file is read: a key only comes from the process env.
 * See evals/README.md for every flag.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { handleChat } from "../src/lib/assistant/orchestrate";
import { createAnthropicProvider, type MessagesClient } from "../src/lib/assistant/anthropic";
import { getOffer, getRecipe, productForOffer } from "../src/lib/catalog";
import { ljubljanaDate } from "../src/lib/promoCalendar";
import type { ChatRequest, ChatResponse, MessageBlock } from "../src/lib/types";
import type { ChatEngine, EngineEvent } from "../src/lib/assistant/v2/contracts";
import { DEFAULT_JUDGE_MODEL, judgeTurn } from "./judge";
import { openPaidGate, PaidRefused } from "./v2/paid";
import { installClock } from "./lib/clock";
import type { BlockSummary, CaseFile, CaseRun, EvalCase, JudgeScore, Metrics, ModelCost, ToolInput, TurnDiag, TurnResult, TurnScore, TurnUsage } from "./lib/types";
import { aggregate, costUsd, parseEngineLogLine, passByTag, SCORER_VERSION, scoreCase } from "./score";
import { familyMarkdown, familyOf, familyScores, type FamilyReport } from "./families";
import { resolveModel } from "../src/lib/assistant/v2/config";
import { assertPinnedDataset } from "./lib/dataset";
import { clockTag, REPLAY_PROFILE, replayMarkdown, resolveClock, scoreReplayCase, summarizeReplay, type ReplayTurnScore } from "./replay";

const here = dirname(fileURLToPath(import.meta.url));
const RealDate = Date;

// ---------------------------------------------------------------- args / env

type Args = {
  engine: "v1" | "v2";
  sets: ("dev" | "holdout")[];
  live: boolean;
  budgetUsd: number;
  concurrency: number;
  judge: boolean;
  judgeModel: string;
  timeoutMs: number;
  only: string[];
  limit: number;
  outDir: string;
  model?: string;
  allowHoldoutLive: boolean;
  /** v1.4: external case file (bare array or {cases}); replaces --set. */
  casesFile?: string;
  repeat: number;
  tags: string[];
  /** v1.4: deterministic stratified sample size (0 = all). */
  sample: number;
  outDirExplicit: boolean;
  /** v1.7: replay clock (ISO, or a named clock such as "archive"); scored with the separate replay profile. */
  clock?: string;
  /** v1.8 (dev v3): only cases of this split ("main" | "validation"); cases without a split count as main. */
  split?: "main" | "validation";
  /** v1.8 (dev v3): only cases of these families. */
  families: string[];
};

function parseArgs(argv: string[]): Args {
  const a: Args = { engine: "v1", sets: ["dev"], live: false, budgetUsd: 0, concurrency: 4, judge: false, judgeModel: DEFAULT_JUDGE_MODEL, timeoutMs: 12_000, only: [], limit: 0, outDir: join(here, "results"), allowHoldoutLive: false, repeat: 1, tags: [], sample: 0, outDirExplicit: false, families: [] };
  const val = (i: number) => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`missing value for ${argv[i]}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    switch (k) {
      case "--engine": a.engine = val(i++) as Args["engine"]; break;
      case "--set": { const v = val(i++); a.sets = v === "both" ? ["dev", "holdout"] : [v as "dev" | "holdout"]; break; }
      case "--live": a.live = true; break;
      case "--budget-usd": a.budgetUsd = Number(val(i++)); break;
      case "--concurrency": a.concurrency = Math.max(1, Number(val(i++))); break;
      case "--judge": a.judge = true; break;
      case "--judge-model": a.judgeModel = val(i++); break;
      case "--timeout-ms": a.timeoutMs = Number(val(i++)); break;
      case "--case": a.only.push(...val(i++).split(",")); break;
      case "--limit": a.limit = Number(val(i++)); break;
      case "--out": a.outDir = resolve(val(i++)); a.outDirExplicit = true; break;
      case "--cases": a.casesFile = resolve(val(i++)); break;
      case "--repeat": a.repeat = Math.max(1, Math.floor(Number(val(i++)))); break;
      case "--tags": a.tags.push(...val(i++).split(",").filter(Boolean)); break;
      case "--sample": a.sample = Math.max(0, Math.floor(Number(val(i++)))); break;
      case "--model": a.model = val(i++); break;
      case "--allow-holdout-live": a.allowHoldoutLive = true; break;
      case "--at-clock": case "--clock": a.clock = val(i++); break;
      case "--split": { const v = val(i++); if (v !== "main" && v !== "validation") throw new Error("--split must be main or validation"); a.split = v; break; }
      case "--family": a.families.push(...val(i++).split(",").filter(Boolean)); break;
      default: throw new Error(`unknown flag ${k}`);
    }
  }
  if (!["v1", "v2"].includes(a.engine)) throw new Error("--engine must be v1 or v2");
  if (argv.includes("--budget-usd") && !(a.budgetUsd > 0)) throw new Error("--budget-usd must be positive");
  if (!Number.isFinite(a.repeat) || !Number.isFinite(a.sample)) throw new Error("--repeat/--sample must be numbers");
  if (a.clock !== undefined) resolveClock(a.clock);
  return a;
}

// ---------------------------------------------------------------- budget

export class BudgetExceeded extends Error {
  constructor() {
    super("budget exceeded");
    this.name = "BudgetExceeded";
  }
}

/** Tracks actual spend and in-flight estimates; refuses a call that could push the total over the limit. */
export class Budget {
  spent = 0;
  private reserved = 0;
  aborted = false;
  constructor(readonly limitUsd: number) {}
  reserve(estimate: number): () => void {
    if (this.spent + this.reserved + estimate > this.limitUsd) {
      this.aborted = true;
      throw new BudgetExceeded();
    }
    this.reserved += estimate;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.reserved -= estimate;
      }
    };
  }
  add(actual: number): void {
    this.spent += actual;
  }
}

/** Upper-bound cost estimate of one messages.create call (input ~3 chars/token, full max_tokens output). */
export function estimateCallCost(model: string, body: { system?: unknown; messages: unknown; max_tokens: number }): number {
  const chars = JSON.stringify(body.system ?? "").length + JSON.stringify(body.messages).length;
  return costUsd(model, { inputTokens: Math.ceil(chars / 3), outputTokens: body.max_tokens });
}

// ---------------------------------------------------------------- shared result building

function summarizeBlocks(blocks: MessageBlock[]): { blocks: BlockSummary[]; productIds: string[]; offerIds: string[]; recipeIds: string[] } {
  const productIds: string[] = [];
  const offerIds: string[] = [];
  const recipeIds: string[] = [];
  const addOffer = (oid: string) => {
    if (!offerIds.includes(oid)) offerIds.push(oid);
    const pid = productForOffer(oid)?.id ?? getOffer(oid)?.productId;
    if (pid && !productIds.includes(pid)) productIds.push(pid);
  };
  const out: BlockSummary[] = blocks.map((b) => {
    if (b.type === "products") {
      b.offerIds.forEach(addOffer);
      return { type: b.type, offerIds: [...b.offerIds] };
    }
    if (b.type === "recipe") {
      recipeIds.push(b.recipeId);
      for (const ing of getRecipe(b.recipeId)?.ingredients ?? []) addOffer(ing.offerId);
      return { type: b.type, recipeId: b.recipeId };
    }
    if (b.type === "discount_timeline") {
      b.currentOfferIds.forEach(addOffer);
      return { type: b.type, offerIds: [...b.currentOfferIds] };
    }
    if (b.type === "choices") return { type: b.type, options: b.options.length };
    return { type: b.type };
  });
  return { blocks: out, productIds, offerIds, recipeIds };
}

function emptyUsage(model: string): TurnUsage {
  return { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 };
}

type TurnArgs = { c: EvalCase; turn: number; history: { role: "user" | "assistant"; text: string; contextProductIds?: string[] }[]; conversationId: string };
type Adapter = {
  id: string;
  describe: string;
  /** True when turns of different cases may run concurrently regardless of `now`. */
  clockFree: boolean;
  runTurn(t: TurnArgs): Promise<{ result: TurnResult; contextProductIds: string[] }>;
};

// ---------------------------------------------------------------- V1 adapter

function v1Adapter(args: Args, budget: Budget | null): Adapter {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const model = (args.model ?? process.env.AI_MODEL ?? "").trim() || "claude-haiku-4-5";
  const live = args.live && !!apiKey;
  if (args.live && !apiKey) throw new Error("--live needs ANTHROPIC_API_KEY (in the process environment; .env is not read)");
  const sdk = live ? new Anthropic({ apiKey, timeout: args.timeoutMs, maxRetries: 0 }) : null;

  return {
    id: "v1",
    describe: live ? `v1 live (${model})` : "v1 deterministic",
    clockFree: false,
    async runTurn({ c, turn, history, conversationId }) {
      const usage = emptyUsage(live ? model : "none");
      let provider = null as ReturnType<typeof createAnthropicProvider> | null;
      if (live && sdk && budget) {
        const client: MessagesClient = {
          messages: {
            async create(body, opts) {
              const release = budget.reserve(estimateCallCost(model, body));
              try {
                const res = await sdk.messages.create(body, opts);
                const u = res.usage;
                const cost = costUsd(model, { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.cache_read_input_tokens ?? 0, cacheWriteTokens: u.cache_creation_input_tokens ?? 0 });
                usage.inputTokens += u.input_tokens;
                usage.outputTokens += u.output_tokens;
                usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
                usage.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
                usage.calls++;
                budget.add(cost);
                return res;
              } finally {
                release();
              }
            },
          },
        };
        provider = createAnthropicProvider({ apiKey, model, timeoutMs: args.timeoutMs, client });
      }
      const req: ChatRequest = {
        conversationId,
        messages: [...history.map((h) => ({ role: h.role, text: h.text, ...(h.contextProductIds ? { contextProductIds: h.contextProductIds } : {}) })), { role: "user", text: c.turns[turn].user }],
        savedProductIds: [],
        spPlus: c.spPlus,
      };
      const t0 = performance.now();
      const res = await handleChat(req, { provider });
      const latencyMs = performance.now() - t0;
      if (res.status !== 200) {
        return { contextProductIds: [], result: { user: c.turns[turn].user, text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [], mode: "error", error: res.body.error, latencyMs, usage: null, costUsd: 0 } };
      }
      const body: ChatResponse = res.body;
      const s = summarizeBlocks(body.message.blocks);
      const cost = live ? costUsd(model, usage) : 0;
      return {
        contextProductIds: body.message.contextProductIds,
        result: { user: c.turns[turn].user, text: body.message.text, ...s, contextProductIds: [...(body.message.contextProductIds ?? [])], toolCalls: [], actions: (body.actions ?? []).map((x) => ({ type: x.type, productId: x.productId })), mode: body.mode, ...(body.notice ? { notice: body.notice } : {}), latencyMs, usage: live ? usage : null, costUsd: cost },
      };
    },
  };
}

// ---------------------------------------------------------------- V2 adapter

async function v2Adapter(args: Args, budget: Budget | null): Promise<Adapter | null> {
  const file = join(here, "..", "src", "lib", "assistant", "v2", "engine.ts");
  if (!existsSync(file)) return null;
  const mod = (await import(pathToFileURL(file).href)) as { createV2Engine?: (opts: Record<string, unknown>) => ChatEngine };
  if (typeof mod.createV2Engine !== "function") return null;
  let maxTurnCost = 0;
  // v1.6: the engine's per-turn log line carries stop reasons, repair and fallback reason; capture it by turn id.
  const engineLog = new Map<string, TurnDiag>();
  const log = (line: string) => {
    const p = parseEngineLogLine(line);
    if (p) engineLog.set(p.turnId, p.diag);
    console.info(line);
  };
  const engine = mod.createV2Engine({ live: args.live, ...(args.model ? { model: args.model } : {}), timeoutMs: args.timeoutMs, log });
  return {
    id: "v2",
    describe: `v2${args.live ? " live" : ""}`,
    clockFree: true,
    async runTurn({ c, turn, history, conversationId }) {
      if (budget?.aborted) throw new BudgetExceeded();
      // V2 runs its own API loop, so reserve an upper estimate per turn (2x the dearest turn so far, min $0.03).
      const release = budget ? budget.reserve(Math.max(0.03, maxTurnCost * 2)) : () => {};
      try {
      const t0 = performance.now();
      let text = "";
      const blocks: MessageBlock[] = [];
      const toolCalls: TurnResult["toolCalls"] = [];
      const actions: NonNullable<TurnResult["actions"]> = [];
      let mode = "live";
      let notice: string | undefined;
      let error: string | undefined;
      let ctx: string[] = [];
      let usage: TurnUsage | null = null;
      let cost = 0;
      let catalogMode: string | undefined;
      let diag: TurnDiag | undefined;
      let costByModel: Record<string, ModelCost> | undefined;
      let toolInputs: ToolInput[] | undefined;
      const turnId = `${conversationId}-t${turn}`;
      engineLog.delete(turnId);
      const stream = engine.run({
        userId: "eval-user",
        conversationId,
        turnId,
        text: c.turns[turn].user,
        history: history.map((h) => ({ role: h.role, text: h.text })),
        spPlus: c.spPlus === "yes" ? true : c.spPlus === "no" ? false : null,
        savedProductIds: [],
        now: new RealDate(c.now),
      });
      for await (const ev of stream as AsyncIterable<EngineEvent>) {
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "block") blocks.push(ev.block);
        else if (ev.type === "tool") toolCalls.push({ name: ev.name, ok: ev.ok, ms: ev.ms });
        else if (ev.type === "action") actions.push({ type: ev.action.type, productId: ev.action.productId });
        else if (ev.type === "error") error = `${ev.code}: ${ev.message}`;
        else if (ev.type === "done") {
          mode = ev.mode;
          notice = ev.notice;
          ctx = ev.contextProductIds;
          if (ev.catalogMode) catalogMode = String(ev.catalogMode);
          diag = diagFromDone(ev as unknown as Record<string, unknown>);
          toolInputs = toolInputsFromDone(ev as unknown as Record<string, unknown>);
          if (ev.usage) {
            usage = { model: ev.usage.model, inputTokens: ev.usage.inputTokens, outputTokens: ev.usage.outputTokens, cacheReadTokens: ev.usage.cacheReadTokens, cacheWriteTokens: ev.usage.cacheWriteTokens, calls: ev.usage.iterations };
            const tc = turnCostFromUsage(ev.usage as unknown as Record<string, unknown>, usage);
            cost = tc.costUsd;
            costByModel = tc.byModel;
            budget?.add(cost);
            maxTurnCost = Math.max(maxTurnCost, cost);
            if (budget && budget.spent >= budget.limitUsd) budget.aborted = true;
          }
        }
      }
      const latencyMs = performance.now() - t0;
      const s = summarizeBlocks(blocks);
      diag ??= engineLog.get(turnId);
      engineLog.delete(turnId);
      return { contextProductIds: ctx, result: { user: c.turns[turn].user, text, ...s, contextProductIds: [...ctx], toolCalls, actions, mode, ...(notice ? { notice } : {}), ...(catalogMode ? { catalogMode } : {}), ...(error ? { error } : {}), latencyMs, usage, costUsd: cost, ...(costByModel ? { costByModel } : {}), ...(toolInputs ? { toolInputs } : {}), ...(diag ? { diag } : {}) } };
      } finally {
        release();
      }
    },
  };
}

const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const finite = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/**
 * E3: cost of a V2 turn from done.usage. A routed turn (CHAT_V2_MODEL_ROUTING=selective|sonnet) uses two models;
 * the engine then reports the exact `costUsd` (each model at its own rate card) and `byModel`, while `usage.model` is
 * only the most expensive model, so the rate card of usage.model is an upper bound. Prefer the reported numbers; a
 * per-model entry without costUsd is priced at its own model's rate card. Without byModel the turn is one model.
 */
export function turnCostFromUsage(u: Record<string, unknown>, usage: TurnUsage): { costUsd: number; byModel: Record<string, ModelCost> } {
  const byModel: Record<string, ModelCost> = {};
  const bm = u.byModel;
  if (bm && typeof bm === "object" && !Array.isArray(bm)) {
    for (const [model, raw] of Object.entries(bm as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      const tokens = { inputTokens: num(r.inputTokens), outputTokens: num(r.outputTokens), cacheReadTokens: num(r.cacheReadTokens), cacheWriteTokens: num(r.cacheWriteTokens) };
      byModel[model] = { ...tokens, costUsd: finite(r.costUsd) ?? costUsd(model, tokens) };
    }
  }
  const models = Object.keys(byModel);
  const total = finite(u.costUsd) ?? (models.length ? models.reduce((a, m) => a + byModel[m].costUsd, 0) : costUsd(usage.model, usage));
  if (!models.length) {
    byModel[usage.model] = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, costUsd: total };
  }
  return { costUsd: total, byModel };
}

/** E1: tool calls with their inputs from done.trace.toolInputs (undefined when the engine does not expose them). */
export function toolInputsFromDone(ev: Record<string, unknown>): ToolInput[] | undefined {
  const t = ev.trace as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object" || !Array.isArray(t.toolInputs)) return undefined;
  return (t.toolInputs as unknown[])
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => ({ name: String(x.name ?? ""), input: x.input ?? null, ok: x.ok !== false }));
}

/** E3: per-model totals over all turns of a run (a turn without costByModel counts under usage.model). */
export function costByModelTotals(runs: CaseRun[]): Record<string, ModelCost & { turns: number }> {
  const out: Record<string, ModelCost & { turns: number }> = {};
  for (const t of runs.flatMap((r) => r.turns)) {
    const per: Record<string, ModelCost> =
      t.costByModel ??
      (t.usage ? { [t.usage.model]: { inputTokens: t.usage.inputTokens, outputTokens: t.usage.outputTokens, cacheReadTokens: t.usage.cacheReadTokens, cacheWriteTokens: t.usage.cacheWriteTokens, costUsd: t.costUsd } } : {});
    for (const [m, v] of Object.entries(per)) {
      const o = (out[m] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, turns: 0 });
      o.inputTokens += v.inputTokens;
      o.outputTokens += v.outputTokens;
      o.cacheReadTokens += v.cacheReadTokens;
      o.cacheWriteTokens += v.cacheWriteTokens;
      o.costUsd += v.costUsd;
      o.turns++;
    }
  }
  return out;
}

/** E1 + E3: markdown sections for cost by model and for failed tool calls with their inputs. */
export function costAndToolsMarkdown(runs: CaseRun[]): string {
  const L: string[] = [];
  const bm = Object.entries(costByModelTotals(runs)).sort((a, b) => b[1].costUsd - a[1].costUsd);
  if (bm.length) {
    L.push("## Cost by model", "", "| Model | Turns | Input | Output | Cache read | Cache write | Cost |", "|---|---|---|---|---|---|---|");
    for (const [m, v] of bm) L.push(`| ${m} | ${v.turns} | ${v.inputTokens} | ${v.outputTokens} | ${v.cacheReadTokens} | ${v.cacheWriteTokens} | $${v.costUsd.toFixed(4)} |`);
    L.push("");
  }
  if (runs.some((r) => r.turns.some((t) => t.toolInputs))) {
    const failed = runs.flatMap((r) => r.turns.flatMap((t, i) => (t.toolInputs ?? []).filter((x) => !x.ok).map((x) => ({ caseId: r.caseId, turn: i, ...x }))));
    L.push(`## Failed tool calls with inputs (${failed.length})`, "");
    for (const f of failed) {
      const inp = JSON.stringify(f.input) ?? "null";
      L.push(`- \`${f.caseId}\` turn ${f.turn + 1}: \`${f.name}\` ${inp.length > 300 ? `${inp.slice(0, 300)}…` : inp}`);
    }
    L.push("");
  }
  return L.join("\n");
}

/**
 * v1.6: structured diagnostics from the done event, when the engine exposes them (`done.trace` with stopReasons /
 * repaired / violations, and `done.fallbackReason` or `trace.fallbackReason`). Null when absent; the log line is used then.
 */
export function diagFromDone(ev: Record<string, unknown>): TurnDiag | undefined {
  const t = ev.trace as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object" || !Array.isArray(t.stopReasons)) return undefined;
  const fr = (ev.fallbackReason ?? t.fallbackReason) as string | undefined;
  const v = t.violations;
  return {
    source: "trace",
    stopReasons: (t.stopReasons as unknown[]).map(String),
    repaired: !!t.repaired,
    ...(fr ? { fallbackReason: String(fr) } : ev.mode === "fallback" ? { fallbackReason: "unknown" } : {}),
    violations: Array.isArray(v) ? v.length : typeof v === "number" ? v : 0,
  };
}

// ---------------------------------------------------------------- driving cases

/**
 * E5: one conversation id per case AND rep ("eval-<case>-r<rep>"), so a repeated run never resumes the V2 session
 * state (shown products, last query, focus) that an earlier rep left for the same case. Max 80 chars, suffix kept.
 */
export function evalConversationId(caseId: string, rep = 1): string {
  const suffix = `-r${rep}`;
  return `eval-${caseId}`.slice(0, 80 - suffix.length) + suffix;
}

/**
 * E5: drop the V2 engine's process-global in-memory session store (`globalThis.__sparkoV2SessionStore`, created
 * lazily by sessionStore.ts) so the next rep starts from an empty store. Returns true when a store existed.
 */
export function resetV2SessionStore(): boolean {
  const g = globalThis as { __sparkoV2SessionStore?: unknown };
  const had = g.__sparkoV2SessionStore !== undefined;
  delete g.__sparkoV2SessionStore;
  return had;
}

async function runCase(c: EvalCase, adapter: Adapter, budget: Budget | null, rep = 1): Promise<CaseRun> {
  const turns: TurnResult[] = [];
  const history: TurnArgs["history"] = [];
  const conversationId = evalConversationId(c.id, rep);
  for (let i = 0; i < c.turns.length; i++) {
    if (budget?.aborted) {
      turns.push({ user: c.turns[i].user, text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [], mode: "skipped", error: "budget exceeded: turn not run", latencyMs: 0, usage: null, costUsd: 0 });
      continue;
    }
    let out: Awaited<ReturnType<Adapter["runTurn"]>>;
    try {
      out = await adapter.runTurn({ c, turn: i, history, conversationId });
    } catch (e) {
      const msg = e instanceof BudgetExceeded ? "budget exceeded: turn not run" : `exception: ${(e as Error).message}`;
      turns.push({ user: c.turns[i].user, text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [], mode: "error", error: msg, latencyMs: 0, usage: null, costUsd: 0 });
      continue;
    }
    turns.push(out.result);
    history.push({ role: "user", text: c.turns[i].user });
    history.push({ role: "assistant", text: out.result.text, contextProductIds: out.contextProductIds });
  }
  return { caseId: c.id, now: c.now, turns };
}

/** V1 reads the wall clock, so cases are grouped by `now` and each group runs under one pinned clock. */
async function runAll(cases: EvalCase[], adapter: Adapter, budget: Budget | null, concurrency: number, onDone: (r: CaseRun) => void, rep = 1): Promise<CaseRun[]> {
  const groups = new Map<string, EvalCase[]>();
  if (adapter.clockFree) groups.set("-", cases);
  else for (const c of cases) groups.set(c.now, [...(groups.get(c.now) ?? []), c]);
  const runs = new Map<string, CaseRun>();
  for (const [now, group] of groups) {
    const handle = adapter.clockFree ? null : installClock(now);
    if (handle) verifyClock(now);
    try {
      let next = 0;
      const worker = async () => {
        while (next < group.length) {
          const c = group[next++];
          const r = await runCase(c, adapter, budget, rep);
          runs.set(c.id, r);
          onDone(r);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, group.length) }, worker));
    } finally {
      handle?.restore();
    }
  }
  return cases.map((c) => runs.get(c.id)!);
}

/** Fails loudly if the shim does not give the engine the case clock (V1 uses promoCalendar's reference date). */
function verifyClock(pinnedIso: string): void {
  const want = ljubljanaDate(new RealDate(pinnedIso));
  const got = ljubljanaDate(new Date());
  if (want !== got || new Date().getTime() < new RealDate(pinnedIso).getTime() - 1 || Math.abs(Date.now() - new RealDate(pinnedIso).getTime()) > 60_000) {
    throw new Error(`clock shim failed: wanted ${want}, engine sees ${got}`);
  }
}

// ---------------------------------------------------------------- case selection

/** FNV-1a 32-bit; stable across runs and platforms. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic stratified sample: strata = first tag; each stratum gets max(1, round(n * share)) cases
 * (trimmed largest-first to hit n), cases ordered within a stratum by hash(id). Same input, same output.
 */
export function stratifiedSample<T extends { id: string; tags: string[] }>(cases: T[], n: number): T[] {
  if (n <= 0 || n >= cases.length) return cases;
  const strata = new Map<string, T[]>();
  for (const c of cases) {
    const k = c.tags[0] ?? "-";
    strata.set(k, [...(strata.get(k) ?? []), c]);
  }
  const keys = [...strata.keys()].sort();
  const alloc = new Map(keys.map((k) => [k, Math.min(strata.get(k)!.length, Math.max(1, Math.round((n * strata.get(k)!.length) / cases.length)))]));
  let total = [...alloc.values()].reduce((a, b) => a + b, 0);
  while (total > n) {
    const k = [...keys].sort((a, b) => alloc.get(b)! - alloc.get(a)! || a.localeCompare(b))[0];
    if (alloc.get(k)! <= 1) break;
    alloc.set(k, alloc.get(k)! - 1);
    total--;
  }
  while (total < n) {
    const k = [...keys].filter((x) => alloc.get(x)! < strata.get(x)!.length).sort((a, b) => strata.get(b)!.length - alloc.get(b)! - (strata.get(a)!.length - alloc.get(a)!) || a.localeCompare(b))[0];
    if (!k) break;
    alloc.set(k, alloc.get(k)! + 1);
    total++;
  }
  const chosen = new Set<string>();
  for (const k of keys) [...strata.get(k)!].sort((a, b) => hash32(a.id) - hash32(b.id) || a.id.localeCompare(b.id)).slice(0, alloc.get(k)).forEach((c) => chosen.add(c.id));
  return cases.filter((c) => chosen.has(c.id));
}

export function selectCases<T extends { id: string; tags: string[]; family?: string; split?: string }>(cases: T[], opts: { only?: string[]; tags?: string[]; sample?: number; limit?: number; split?: "main" | "validation"; families?: string[] }): T[] {
  let out = cases;
  if (opts.split) out = out.filter((c) => (c.split === "validation" ? "validation" : "main") === opts.split);
  if (opts.families?.length) out = out.filter((c) => opts.families!.includes(familyOf(c)));
  if (opts.only?.length) out = out.filter((c) => opts.only!.includes(c.id));
  if (opts.tags?.length) out = out.filter((c) => c.tags.some((t) => opts.tags!.includes(t)));
  if (opts.sample) out = stratifiedSample(out, opts.sample);
  if (opts.limit && opts.limit > 0) out = out.slice(0, opts.limit);
  return out;
}

function loadCases(file: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(file, "utf8")) as CaseFile | EvalCase[];
  return Array.isArray(raw) ? raw : raw.cases;
}

// ---------------------------------------------------------------- reporting

const pct = (x: number | null) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);

function markdown(meta: Record<string, unknown>, m: Metrics, byTag: ReturnType<typeof passByTag>, cases: EvalCase[], scores: TurnScore[], judge: JudgeScore[] | null): string {
  const L: string[] = [];
  L.push(`# SPARko benchmark: ${meta.label} on ${meta.set}`, "");
  L.push(`Run ${meta.startedAt}. ${m.cases} cases, ${m.turns} turns. Engine cost $${m.totalCostUsd.toFixed(4)}${meta.judgeCostUsd ? `, judge cost $${(meta.judgeCostUsd as number).toFixed(4)}` : ""}.`, "");
  L.push("| Metric | Value |", "|---|---|");
  L.push(`| Turn pass rate | ${pct(m.passRate)} |`, `| Task completion (cases fully passed) | ${pct(m.taskCompletion ?? null)} |`, `| Accuracy | ${pct(m.accuracy)} |`, `| Retrieval relevance | ${pct(m.retrievalRelevance ?? null)} |`, `| Exact-variant accuracy | ${pct(m.exactVariantAccuracy ?? null)} |`, `| Relevance | ${pct(m.relevance)} |`, `| Factual reliability | ${pct(m.factualReliability)} |`, `| Price/calculation correctness | ${pct(m.priceCorrectness ?? null)} |`, `| Critical failures | ${m.hardFailCount} |`, `| Context retention (turn 2+, n=${m.contextTurns ?? "?"}) | ${pct(m.contextRetention)} |`, `| Tool correctness (n=${m.toolTurns ?? "?"}) | ${pct(m.toolCorrectness)} |`);
  L.push(`| Latency p50 / p95 | ${m.latencyP50Ms.toFixed(0)} ms / ${m.latencyP95Ms.toFixed(0)} ms |`, `| Cost per turn | $${m.costPerTurnUsd.toFixed(5)} |`);
  const a = m.answerSource;
  if (a) {
    const fr = Object.entries(a.fallbackReasons).map(([k, v]) => `${k} ${v}`).join(", ");
    const sr = Object.entries(a.stopReasonCounts).map(([k, v]) => `${k} ${v}`).join(", ");
    L.push(`| Answers: live / fallback / empty | ${a.live} / ${a.fallback} / ${a.empty} (errors ${a.error}) |`, `| Passing turns answered by fallback | ${a.fallbackPasses} |`, `| Diagnostics (n=${a.withDiag}): repaired | ${a.repaired} |`, `| Fallback reasons | ${fr || "none"} |`, `| First-pass stop reasons | ${sr || "n/a"} |`);
  }
  if (m.judge) L.push(`| Judge (1-5, n=${m.judge.n}) | naturalness ${m.judge.naturalness.toFixed(2)}, helpfulness ${m.judge.helpfulness.toFixed(2)}, Slovenian ${m.judge.slovenian.toFixed(2)} |`);
  L.push("", "## Pass rate by tag", "", "| Tag | Turns | Pass |", "|---|---|---|");
  for (const [t, v] of Object.entries(byTag).sort()) L.push(`| ${t} | ${v.turns} | ${pct(v.pass / v.turns)} |`);
  const crit = scores.filter((s) => s.hardFails.length);
  L.push("", `## Critical-failure audit (${crit.length} turns)`, "");
  for (const s of crit) L.push(`- \`${s.caseId}\` turn ${s.turn + 1}: ${s.hardFails.join("; ")}`);
  const failing = scores.filter((s) => !s.pass);
  L.push("", `## Failing turns (${failing.length})`, "");
  for (const s of failing) L.push(`- \`${s.caseId}\` turn ${s.turn + 1}: ${s.failures.join("; ")}`);
  void cases;
  void judge;
  return L.join("\n") + "\n";
}

// ---------------------------------------------------------------- main

/** Exported for tests (S9 A5-02). `env` is only consulted by the paid gate. */
export async function main(argv: string[] = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<void> {
  const args = parseArgs(argv);
  // S9 A5-02: anything that can spend (--live engine, --judge) passes the paid gate FIRST, before any SDK client,
  // engine or output directory exists. No implicit budget: --budget-usd must be given.
  if (args.live || args.judge) {
    try {
      args.budgetUsd = openPaidGate(argv, env).capUsd;
    } catch (e) {
      if (!(e instanceof PaidRefused)) throw e;
      console.error(`${e.message}. Nothing run, 0 USD spent.`);
      process.exitCode = 2;
      return;
    }
  }
  const startedAt = new RealDate();
  const budget = args.live ? new Budget(args.budgetUsd) : null;
  // The V2 engine builds its own client from ANTHROPIC_API_KEY (it ignores opts.live), so a run without --live would
  // spend money with no budget. Without --live, hide the key: V2 then answers through its deterministic fallback.
  if (args.engine === "v2" && !args.live) delete process.env.ANTHROPIC_API_KEY;

  let adapter: Adapter;
  if (args.engine === "v1") adapter = v1Adapter(args, budget);
  else {
    const a = await v2Adapter(args, budget);
    if (!a) {
      console.error("V2 engine not available: src/lib/assistant/v2/engine.ts with export createV2Engine(opts) was not found. Nothing run.");
      process.exitCode = 2;
      return;
    }
    adapter = a;
  }
  if (args.live && args.sets.includes("holdout") && !args.allowHoldoutLive) {
    console.error("Refusing live run on the holdout set (holdout is never used for tuning). Pass --allow-holdout-live only for a final, one-off measurement.");
    process.exitCode = 2;
    return;
  }

  const judgeClient = args.judge && process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY.trim(), maxRetries: 1 }) : null;
  if (args.judge && !judgeClient) console.error("--judge ignored: no ANTHROPIC_API_KEY");
  // The judge draws on the same budget as the engine, so --budget-usd caps the whole run.
  const judgeBudget = budget ?? new Budget(args.budgetUsd);

  // External case files inside holdout-private/ write their results there (never into the git worktree).
  if (args.casesFile && !args.outDirExplicit && /holdout-private/i.test(args.casesFile)) args.outDir = join(dirname(args.casesFile), "results");
  if (args.casesFile && args.live && /holdout/i.test(args.casesFile) && !args.allowHoldoutLive) {
    console.error("Refusing live run on a holdout case file. Pass --allow-holdout-live only for a final, one-off measurement.");
    process.exitCode = 2;
    return;
  }
  mkdirSync(args.outDir, { recursive: true });
  const jobs: { set: string; file: string }[] = args.casesFile
    ? [{ set: "ext-" + (args.casesFile.split(/[\\/]/).pop() ?? "cases").replace(/\.json$/i, ""), file: args.casesFile }]
    : args.sets.map((set) => ({ set, file: join(here, "cases", `${set}.json`) }));
  const repeatSummary: { set: string; rep: number; passRate: number; critical: number; cost: number; famMain: number | null; famVal: number | null }[] = [];
  for (const job of jobs) for (let rep = 1; rep <= args.repeat; rep++) {
    const set = job.set;
    if (budget?.aborted) break;
    const selected = selectCases(loadCases(job.file), { only: args.only, tags: args.tags, sample: args.sample, limit: args.limit, split: args.split, families: args.families });
    // Replay: the same user turns at another clock. The case's own clock is kept in meta.originalNow.
    const clockIso = args.clock !== undefined ? resolveClock(args.clock) : null;
    const cases = clockIso ? selected.map((c) => ({ ...c, now: clockIso })) : selected;
    console.error(`[${adapter.describe}] ${set}${args.repeat > 1 ? ` rep ${rep}/${args.repeat}` : ""}: ${cases.length} cases${budget ? `, budget $${args.budgetUsd} (spent $${budget.spent.toFixed(4)})` : ""}`);

    // E5: every rep starts with an empty V2 session store (and uses its own conversation ids, see evalConversationId).
    resetV2SessionStore();
    let done = 0;
    const runs = await runAll(cases, adapter, budget, args.concurrency, () => {
      done++;
      if (done % 10 === 0 || done === cases.length) console.error(`  ${done}/${cases.length}${budget ? ` spent $${budget.spent.toFixed(4)}` : ""}`);
    }, rep);

    // Replay runs are scored ONLY with the replay profile (never with the dev assertions at the wrong clock, and never
    // mixed into a dev pass rate). Skipped checks are counted in replay.skippedChecks.
    const skips: Record<string, number> = {};
    const scores: TurnScore[] = clockIso ? selected.flatMap((c, i) => scoreReplayCase(c, runs[i], clockIso, skips)) : cases.flatMap((c, i) => scoreCase(c, runs[i]));
    const metrics = aggregate(cases, runs, scores);
    const replay = clockIso ? summarizeReplay(scores as ReplayTurnScore[], runs, clockIso, skips) : null;

    // optional judge
    const judged: { caseId: string; turn: number; score: JudgeScore }[] = [];
    let judgeCost = 0;
    if (judgeClient) {
      const jobs: { c: EvalCase; i: number; tr: TurnResult }[] = [];
      cases.forEach((c, ci) => c.turns.forEach((_, i) => runs[ci].turns[i] && runs[ci].turns[i].text && jobs.push({ c, i, tr: runs[ci].turns[i] })));
      let next = 0;
      const worker = async () => {
        while (next < jobs.length) {
          const j = jobs[next++];
          let release: (() => void) | null = null;
          try {
            release = judgeBudget.reserve(0.01);
            const r = await judgeTurn(judgeClient, args.judgeModel, j.c, j.i, j.tr);
            judgeBudget.add(r.costUsd);
            judgeCost += r.costUsd;
            judged.push({ caseId: j.c.id, turn: j.i, score: r.score });
          } catch (e) {
            if (e instanceof BudgetExceeded) return;
            console.error(`  judge error on ${j.c.id}#${j.i + 1}: ${(e as Error).message.slice(0, 120)}`);
          } finally {
            release?.();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(args.concurrency, 4) }, worker));
      if (judged.length) {
        const avg = (k: keyof JudgeScore) => judged.reduce((a, j) => a + (j.score[k] as number), 0) / judged.length;
        metrics.judge = { naturalness: avg("naturalness"), helpfulness: avg("helpfulness"), slovenian: avg("slovenian"), n: judged.length };
      }
    }

    const byTag = passByTag(cases, scores);
    // dev v3: family scoring when the cases carry families (never for replay runs)
    const families: FamilyReport | null = !clockIso && cases.some((c) => c.family) ? familyScores(cases, scores) : null;
    const stamp = startedAt.toISOString().replace(/[:.]/g, "-") + (args.repeat > 1 ? `-r${rep}` : "");
    const label = adapter.id + (args.engine === "v1" ? (args.live ? "-live" : "-det") : args.live ? "-live" : "") + (args.clock !== undefined ? `-${clockTag(args.clock)}` : "");
    const meta = {
      label: adapter.describe,
      engine: adapter.id,
      set,
      casesFile: job.file,
      selection: { only: args.only, tags: args.tags, sample: args.sample, limit: args.limit, split: args.split ?? null, families: args.families, repeat: rep, of: args.repeat },
      live: args.live,
      model: !args.live ? null : args.engine === "v2" ? (args.model ?? resolveModel()) : (args.model ?? process.env.AI_MODEL ?? "claude-haiku-4-5"),
      startedAt: startedAt.toISOString(),
      budgetUsd: args.live ? args.budgetUsd : null,
      budgetAborted: budget?.aborted ?? false,
      judgeModel: judgeClient ? args.judgeModel : null,
      judgeCostUsd: judgeCost,
      judged: judged.length,
      scoringProfile: clockIso ? REPLAY_PROFILE : "dev",
      scorerVersion: SCORER_VERSION,
      clock: clockIso,
      clockArg: args.clock ?? null,
      originalNow: clockIso ? Object.fromEntries(selected.map((c) => [c.id, c.now])) : null,
    };
    const costByModel = costByModelTotals(runs);
    const report = { meta, metrics, costByModel, byTag, ...(families ? { families } : {}), scores, judge: judged, runs, ...(replay ? { replay } : {}) };
    const base = join(args.outDir, `${stamp}-${label}-${set}`);
    writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
    writeFileSync(`${base}.md`, replay ? replayMarkdown(meta, metrics, replay, scores as ReplayTurnScore[]) : markdown(meta, metrics, byTag, cases, scores, null) + (families ? "\n" + familyMarkdown(families) : "") + "\n" + costAndToolsMarkdown(runs));
    console.log(JSON.stringify(replay ? { set, rep, report: `${base}.json`, scoringProfile: REPLAY_PROFILE, replay, latencyP50Ms: metrics.latencyP50Ms, latencyP95Ms: metrics.latencyP95Ms, totalCostUsd: metrics.totalCostUsd, judge: metrics.judge, budgetAborted: meta.budgetAborted } : { set, rep, report: `${base}.json`, ...metrics, ...(families ? { familySummary: { main: families.main, validation: families.validation } } : {}), budgetAborted: meta.budgetAborted }, null, 2));
    repeatSummary.push({ set, rep, passRate: metrics.passRate, critical: metrics.hardFailCount, cost: metrics.totalCostUsd, famMain: families?.main.familyPassRate ?? null, famVal: families?.validation.familyPassRate ?? null });
  }
  if (args.repeat > 1) console.error(`repeats: ${repeatSummary.map((r) => `${r.set}#${r.rep} pass ${pct(r.passRate)}${r.famMain != null ? ` fam main ${pct(r.famMain)} val ${pct(r.famVal)}` : ""} crit ${r.critical} $${r.cost.toFixed(4)}`).join(" | ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assertPinnedDataset();
  main().catch((e) => {
    console.error(`run failed: ${(e as Error).message}`);
    process.exitCode = 1;
  });
}
