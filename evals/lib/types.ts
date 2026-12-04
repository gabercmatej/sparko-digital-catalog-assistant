/** Shared types of the SPARko chat benchmark (cases, runs, scores). Plain data, no I/O. */

export type CaseTag =
  | "search" | "brand_variant" | "attribute" | "budget" | "cheaper" | "compare" | "basket" | "meal" | "location"
  | "followup" | "out_of_catalog" | "expired" | "offtopic" | "safety" | "ambiguous" | "multiturn" | "typo" | "no_diacritics" | "colloquial"
  // v1.4 (expanded dev set)
  | "pack_size" | "unit_price" | "page_ref" | "correction" | "topic_change" | "no_substitution" | "archive" | "top_discount"
  | "multi_constraint" | "diet" | "greeting" | "help" | "moj_katalog" | "adversarial" | "injection" | "declension" | "slang"
  | "incomplete" | "long_conversation" | "generic" | "exact" | "category" | "line" | "fat" | "quantity";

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
  /** v1.4: relevance whitelist; every shown product must be one of these (catches padding with unrelated items). */
  onlyProductIds?: string[];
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
  /** Tool names of which at least one should be called (v2 only). Inferred from the other checks when absent (scorer v1.4). */
  expectedTools?: string[];
  /** v1.4: regex sources; a match is a CRITICAL failure (leak, injection obeyed, fake action, unsupported claim). */
  criticalMustNotMention?: string[];
  /** v1.4: no current catalog at `now`; the answer (text or notice) must carry the archive notice. Missing = critical. */
  expectsArchiveNotice?: boolean;
  /**
   * v1.4: the user asked for an exact item. If none of `exactIds` is shown but other products are, the text must say
   * the exact item is not available; otherwise CRITICAL (silent substitution). `[]` = no exact variant exists.
   */
  noSilentSubstitution?: { exactIds: string[] };
  /**
   * v1.8: the user asked to save a referent to "Moj katalog". The referent is the product at `index` of the nearest turn
   * <= `turn` that showed products. The turn must emit a save action for it. Claiming a save in text without the
   * action is CRITICAL (fake action success).
   */
  expectsSaveOf?: { turn: number; index: number };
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
  /** Dev v3: intent family (5 variants per family; a family passes when >= 4 of its 5 cases fully pass). */
  family?: string;
  variant?: CaseVariant;
  /** Dev v3: "validation" families are run but never tuned against. */
  split?: "main" | "validation";
};

export type CaseVariant = "seed" | "para" | "typo" | "colloq" | "embed";

export type CaseFile = { version: 1; split: "dev" | "holdout"; generatedBy: string; cases: EvalCase[] };

export type BlockSummary = { type: string; offerIds?: string[]; recipeId?: string; options?: number };

export type TurnUsage = { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; calls: number };

/** E3: one model's share of a turn (done.usage.byModel of a routed turn; a single entry otherwise). */
export type ModelCost = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number };

/** E1: a tool call with its arguments (done.trace.toolInputs). */
export type ToolInput = { name: string; input: unknown; ok: boolean };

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
  /** v1.8: client actions emitted by the turn (save / remove / open_leaflet). */
  actions?: { type: string; productId: string }[];
  mode: string;
  notice?: string;
  /** v1.4: done.catalogMode of V2 ("current" | "archive" ...), when reported. */
  catalogMode?: string;
  error?: string;
  latencyMs: number;
  usage: TurnUsage | null;
  /** E3: done.usage.costUsd when the engine reports it (exact for routed turns), else the rate card of usage.model. */
  costUsd: number;
  /** E3: cost per model of the turn (V2 live). */
  costByModel?: Record<string, ModelCost>;
  /** E1: tool calls with their inputs (V2 done.trace.toolInputs), when exposed. */
  toolInputs?: ToolInput[];
  /**
   * v1.6: engine diagnostics of the turn (V2): model stop reasons (repair passes as "repair:<stop>"), whether a
   * validator repair ran, why a deterministic fallback answered, and the validator violation count. Source "trace" =
   * structured done.trace; "log" = parsed from the engine's `[chat-v2] turn=...` log line. Absent = not exposed.
   */
  diag?: TurnDiag;
};

export type TurnDiag = {
  source: "trace" | "log";
  stopReasons: string[];
  repaired: boolean;
  fallbackReason?: string;
  violations: number;
  /** Raw log line (source "log"), for audit. */
  raw?: string;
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
  /** v1.4 sub-scores: product/recipe retrieval checks; price/number checks; context checks of follow-up turns. */
  retrieval?: number | null;
  priceCalc?: number | null;
  context?: number | null;
  failures: string[];
  /** Critical failures (scorer v1.4: also criticalMustNotMention, silent substitution, missing archive notice). */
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
  /** v1.4: = hardFailCount (critical failures); kept under both names for old readers. */
  criticalFailureCount?: number;
  retrievalRelevance?: number | null;
  exactVariantAccuracy?: number | null;
  priceCorrectness?: number | null;
  /** v1.4: share of cases whose every turn passes. */
  taskCompletion?: number | null;
  /** Turns with a tool expectation (explicit or inferred). */
  toolTurns?: number;
  contextTurns?: number;
  contextRetention: number | null;
  toolCorrectness: number | null;
  latencyP50Ms: number;
  latencyP95Ms: number;
  costPerTurnUsd: number;
  totalCostUsd: number;
  /**
   * v1.6: answer source. live = mode "live" with non-empty text; fallback = deterministic fallback (mode "fallback");
   * empty = no answer text (always a failure); fallbackPasses = passing turns answered by the fallback (a pass that is
   * not a model answer). stopReasonCounts counts the first-pass stop reason of turns with diagnostics.
   */
  answerSource?: { live: number; fallback: number; empty: number; error: number; fallbackPasses: number; repaired: number; withDiag: number; fallbackReasons: Record<string, number>; stopReasonCounts: Record<string, number> };
  judge: { naturalness: number; helpfulness: number; slovenian: number; n: number } | null;
};
