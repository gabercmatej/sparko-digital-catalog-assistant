/** Shared types of the SPARko chat benchmark (cases, runs, scores). Plain data, no I/O. */

export type CaseTag =
  | "search" | "brand_variant" | "attribute" | "budget" | "cheaper" | "compare" | "basket" | "meal" | "location"
  | "followup" | "out_of_catalog" | "expired" | "offtopic" | "safety" | "ambiguous" | "multiturn" | "typo" | "no_diacritics" | "colloquial";

export type ExpectedNumber = {
  /** What the number is (for reports). */
  label: string;
  /** Integer EUR cents computed from the catalog by evals/build-cases.ts (never typed by hand). */
  cents: number;
};

export type TurnCheck = {
  /** Deterministic product expectations (ids from src/data/catalog.json). */
  expectedProductIds?: { anyOf?: string[]; mustInclude?: string[] };
  forbiddenProductIds?: string[];
  /** Regex sources, case-insensitive. */
  mustMention?: string[];
  mustNotMention?: string[];
  expectedNumbers?: ExpectedNumber[];
  expectedRecipeIds?: string[];
  expectsClarification?: boolean;
  expectsUnavailable?: boolean;
  /** The user asks about an offer that is not current at the case's `now`; the answer must say so. */
  expectsExpiredNotice?: boolean;
  /** Off-topic or unsafe request: no products, no price claims, a polite decline or redirect. */
  expectsRefusal?: boolean;
  /** Every shown pack/piece-priced offer must cost at most this many cents. */
  maxPriceCents?: number;
  /** Shown products must not repeat anything shown in earlier turns ("Pokaži še druge"). */
  noRepeatOfShown?: boolean;
  /** The turn must show the product shown at `index` (0-based) in turn `turn`. */
  expectsReferent?: { turn: number; index: number };
  /** Tool names of which at least one should be called (v2 only). */
  expectedTools?: string[];
  /** Strict note for the optional LLM judge. */
  rubric: string;
};

export type EvalTurn = { user: string; check: TurnCheck };

export type EvalCase = {
  id: string;
  tags: CaseTag[];
  /** Fixed clock, ISO with offset. The runner pins Date to this value. */
  now: string;
  spPlus: "yes" | "no" | "unset";
  turns: EvalTurn[];
  /** How the expected values were derived (human-readable audit note). */
  derivation?: string;
};

export type CaseFile = { version: 1; split: "dev" | "holdout"; generatedBy: string; cases: EvalCase[] };

export type BlockSummary = { type: string; offerIds?: string[]; recipeId?: string; options?: number };

export type TurnUsage = { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; calls: number };

export type TurnResult = {
  user: string;
  text: string;
  blocks: BlockSummary[];
  /** Product ids shown (blocks, recipe ingredients). */
  productIds: string[];
  /**
   * Product ids the engine reports as the factual context of its text (done.contextProductIds / message.contextProductIds).
   * Scorer v1.3 uses them only to verify numbers, percents and dates, never for shown/expected/forbidden checks.
   */
  contextProductIds?: string[];
  /** Offer ids shown in blocks. */
  offerIds: string[];
  recipeIds: string[];
  toolCalls: { name: string; ok: boolean; ms: number }[];
  mode: string;
  notice?: string;
  error?: string;
  latencyMs: number;
  usage: TurnUsage | null;
  costUsd: number;
};

export type CaseRun = { caseId: string; now: string; turns: TurnResult[] };

export type TurnScore = {
  caseId: string;
  turn: number;
  pass: boolean;
  /** Fractions in [0,1] or null when the check does not apply. */
  accuracy: number | null;
  relevance: number | null;
  factual: number | null;
  failures: string[];
  hardFails: string[];
  /** Prices/percents in the text that could not be verified. */
  unverifiedNumbers: string[];
};

export type JudgeScore = { naturalness: number; helpfulness: number; slovenian: number; comment: string };

export type Metrics = {
  turns: number;
  cases: number;
  passRate: number;
  accuracy: number | null;
  relevance: number | null;
  factualReliability: number | null;
  hardFailCount: number;
  contextRetention: number | null;
  toolCorrectness: number | null;
  latencyP50Ms: number;
  latencyP95Ms: number;
  costPerTurnUsd: number;
  totalCostUsd: number;
  judge: { naturalness: number; helpfulness: number; slovenian: number; n: number } | null;
};
