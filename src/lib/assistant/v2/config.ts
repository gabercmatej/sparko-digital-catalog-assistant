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

export function resolveModel(env: Env = process.env): string {
  return (env.CHAT_V2_MODEL ?? "").trim() || V2_DEFAULT_MODEL;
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

/** USD per million tokens (input, output). Cache reads ≈ 0.1× input, 5-minute cache writes 1.25× input. */
const PRICING: { match: RegExp; input: number; output: number }[] = [
  { match: /haiku-5/, input: 0.1, output: 0.5 },
  { match: /haiku-4/, input: 1, output: 5 },
  { match: /sonnet-5/, input: 2, output: 10 },
  { match: /sonnet-4/, input: 3, output: 15 },
  { match: /opus-5/, input: 4, output: 20 },
  { match: /opus-4/, input: 5, output: 25 },
];

/** Estimated cost of a turn in USD (list prices, prompts ≤ 100K tokens). Unknown model → priced like Sonnet. */
export function costUsd(u: Pick<EngineUsage, "model" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): number {
  const p = PRICING.find((x) => x.match.test(u.model)) ?? { input: 3, output: 15 };
  const usd = (u.inputTokens * p.input + u.cacheReadTokens * p.input * 0.1 + u.cacheWriteTokens * p.input * 1.25 + u.outputTokens * p.output) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
