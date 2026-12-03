/**
 * Chat V2 configuration: the route switch (CHAT_V2_MODE, see ./access.ts), model / effort selection, loop budgets and pricing.
 * Pure (reads only the env object it is given), safe to import from tests.
 */
import { resolveV2Mode } from "./access";
import type { EngineUsage } from "./contracts";

export const V2_DEFAULT_MODEL = "claude-haiku-5-5";

export type V2Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORTS: readonly V2Effort[] = ["low", "medium", "high", "xhigh", "max"];

type Env = Record<string, string | undefined>;

/**
 * True when the /api/chat/v2 route exists at all (CHAT_V2_MODE is not "off"; see ./access.ts). Whether a given
 * account may use it is decided per request by resolveChatEngine.
 */
export function isV2Enabled(env: Env = process.env): boolean {
  return resolveV2Mode(env) !== "off";
}

let warnedModel: string | null = null;

/**
 * F-10: CHAT_V2_MODEL must name a model this file can price. A typo or a retired id would otherwise make every turn
 * fail (and be priced at a guess); it falls back to the default model and logs once per value (never the env itself).
 */
export function resolveModel(env: Env = process.env, warn: (msg: string) => void = console.warn): string {
  const v = (env.CHAT_V2_MODEL ?? "").trim();
  if (!v) return V2_DEFAULT_MODEL;
  if (isKnownModel(v)) return v;
  if (warnedModel !== v) {
    warnedModel = v;
    warn(`[chat-v2] CHAT_V2_MODEL is not a known model id; using ${V2_DEFAULT_MODEL}`);
  }
  return V2_DEFAULT_MODEL;
}

export function isKnownModel(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODEL_PRICES, id);
}

/** Effort from CHAT_V2_EFFORT; unset or unknown → undefined (the model's default, `medium` on Haiku 5.5). */
export function resolveEffort(env: Env = process.env): V2Effort | undefined {
  const v = (env.CHAT_V2_EFFORT ?? "").trim().toLowerCase();
  return (EFFORTS as readonly string[]).includes(v) ? (v as V2Effort) : undefined;
}

/** Hard limits of one turn. */
export type V2Budget = {
  /** Model calls in the tool loop (the repair call is extra and bounded separately). */
  maxIterations: number;
  /** Tool calls summed over the turn. */
  maxToolCalls: number;
  /** Wall-clock deadline of the whole turn, ms. */
  deadlineMs: number;
  /** Deterministic prefetch budget, ms. */
  prefetchMs: number;
  /** Per-tool timeout, ms. */
  toolTimeoutMs: number;
  /** max_tokens of one model call (adaptive thinking counts toward it). */
  maxTokens: number;
  /**
   * max_tokens of the single repair call. The repair rewrites the rest of a full answer (thinking included), so it gets
   * the same room as a normal call; a repair that still hits the limit is discarded (see orchestrator `repair`).
   */
  repairMaxTokens: number;
};

export const DEFAULT_BUDGET: V2Budget = {
  maxIterations: 6,
  maxToolCalls: 12,
  deadlineMs: 20_000,
  prefetchMs: 150,
  toolTimeoutMs: 4_000,
  maxTokens: 2_000,
  repairMaxTokens: 2_000,
};

/**
 * List prices, USD per million tokens. cacheRead is the multiple of the input price for cache reads (0.1× on most
 * models, 0.05× on Opus 5.5 / Sonnet 5.5, 0.025× on Fable / Mythos 5.1 and 5.2); 5-minute cache writes are 1.25× input.
 * `long` is the rate card of a call whose prompt (input + cache read + cache write) exceeds LONG_PROMPT_TOKENS
 * (Haiku 5.5: $0.50 / $2.50).
 */
type Price = { input: number; output: number; cacheRead: number; long?: { input: number; output: number } };
const MODEL_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.025 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.025 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.025 },
  "claude-mythos-5-1": { input: 10, output: 50, cacheRead: 0.025 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 0.1 },
  "claude-mythos-5": { input: 10, output: 50, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.05 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.1 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.1 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.1 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.1, long: { input: 0.5, output: 2.5 } },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, cacheRead: 0.1 },
};

/** A call whose prompt is longer than this is billed on the model's long rate card, when it has one. */
export const LONG_PROMPT_TOKENS = 100_000;

/** The most expensive known card: an unknown model is never priced below what it could cost. */
const UNKNOWN_PRICE: Price = { input: 10, output: 50, cacheRead: 0.1 };
let warnedPrice: string | null = null;

/** Token counts of one call, or a sum of calls. */
export type TokenCounts = Pick<EngineUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">;

/** Is this one call's prompt on the long rate card? */
export function isLongPrompt(call: Pick<TokenCounts, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens">): boolean {
  return call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens > LONG_PROMPT_TOKENS;
}

function priceOf(model: string, warn: (msg: string) => void): Price {
  const p = MODEL_PRICES[model];
  if (p) return p;
  if (warnedPrice !== model) {
    warnedPrice = model;
    warn(`[chat-v2] no price for model ${model}; costing at the highest known rate`);
  }
  return UNKNOWN_PRICE;
}

function tokensUsd(t: TokenCounts, input: number, output: number, cacheRead: number): number {
  return t.inputTokens * input + t.cacheReadTokens * input * cacheRead + t.cacheWriteTokens * input * 1.25 + t.outputTokens * output;
}

/**
 * Estimated cost of a turn in USD at list prices. `longPrompt` is the part of the counts that came from calls on the
 * long rate card (see isLongPrompt); it is included in the totals. An unknown model is costed at the highest known
 * rate and logged once — never silently at a guess.
 */
export function costUsd(
  u: Pick<EngineUsage, "model"> & TokenCounts & { longPrompt?: TokenCounts },
  warn: (msg: string) => void = console.warn,
): number {
  const p = priceOf(u.model, warn);
  const long = u.longPrompt && p.long ? u.longPrompt : null;
  const short: TokenCounts = long
    ? {
        inputTokens: Math.max(0, u.inputTokens - long.inputTokens),
        outputTokens: Math.max(0, u.outputTokens - long.outputTokens),
        cacheReadTokens: Math.max(0, u.cacheReadTokens - long.cacheReadTokens),
        cacheWriteTokens: Math.max(0, u.cacheWriteTokens - long.cacheWriteTokens),
      }
    : u;
  let usd = tokensUsd(short, p.input, p.output, p.cacheRead);
  if (long && p.long) usd += tokensUsd(long, p.long.input, p.long.output, p.cacheRead);
  return Math.round(usd) / 1_000_000; // usd is in micro-dollars here (per-MTok price × tokens)
}
