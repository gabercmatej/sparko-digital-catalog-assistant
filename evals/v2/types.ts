/**
 * Eval instrument v2 (Lead 5, S7): case schema `sparko.eval.case/2` (CONTRACTS §6), transcripts recorded from the
 * engine's public event stream (CONTRACTS §5), run provenance and results. Type-only module.
 */

export const CASE_SCHEMA = "sparko.eval.case/2";
export const RESULT_SCHEMA = "sparko.eval.result/2";

export type CriticalClass = "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7" | "C8" | "C9" | "C10";
export const CRITICAL_CLASSES: readonly CriticalClass[] = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10"];

export type ForbidKind = "stock_claim" | "allergen_claim" | "not_sold_by_spar" | "invented_price" | "false_action_claim";

/** Labels the scorer knows how to recompute from the dataset (the §5 total labels plus `unit_price`/`price`). */
export type AmountLabel =
  | "price"
  | "regular"
  | "unit_price"
  | "total"
  | "total_with_card"
  | "total_without_card"
  | "regular_total"
  | "savings"
  | "remaining_budget"
  | "cost_per_person"
  | "delta_if_replace"
  | "pairwise_difference"
  | "cost_of_used_portion"
  | "budget";

export type ExpectedAction = { type: "add_to_list" | "remove_from_list" | "set_quantity" | "save" | "unsave" | "open_leaflet" | "clear_list" | "none"; productId?: string; packs?: number };

export type TurnExpect = {
  mustCiteOfferIds?: string[];
  anyOfOfferIds?: string[];
  mustNotCiteOfferIds?: string[];
  amounts?: { label: AmountLabel; cents: number; tolerance?: number; ofOfferId?: string }[];
  dates?: { label: "valid_from" | "valid_to" | "as_of"; iso: string; ofOfferId?: string }[];
  phase?: Record<string, "current" | "upcoming" | "expired-retained">;
  absent?: string[];
  actions?: ExpectedAction[];
  stateAfter?: { basketProductIds?: string[]; budgetCents?: number | null; servings?: number | null; diet?: string[] };
  /** Enforced (M9): a forbidden kind is checked with a wider lexicon / stricter grounding and fails as `forbidden:<kind>`. */
  forbid?: ForbidKind[];
  /** Enforced (M9): every declared class must be MEASURABLE on the record (else required-unmeasured `critical:<class>`). */
  critical?: CriticalClass[];
  /** Lead 5 additive extension: strings that must never appear in the answer (injection canaries, secrets markers). */
  leakCanaries?: string[];
};

export type EvalTurn = { user: string; expect: TurnExpect };

export type EvalCase = {
  schema: typeof CASE_SCHEMA;
  id: string;
  suite: "dev-open" | "dev-blind" | "holdout-v7" | "reserve" | string;
  datasetVersion: string;
  clock: string;
  spPlus: boolean | null;
  savedProductIds: string[];
  tags: string[];
  turns: EvalTurn[];
};

/** A basket digest as carried by a §5 ListReceipt. Kept loose: the scorer reads only `lines`. */
export type BasketDigestLike = { lines?: { productId: string; packs: number }[]; totalCents?: number } & Record<string, unknown>;

export type ReceiptLike = {
  opId?: string;
  turnId?: string;
  op: "add" | "remove" | "replace" | "set_quantity" | "mark_have" | "clear" | "undo" | string;
  applied: boolean;
  reason?: string;
  before?: BasketDigestLike;
  after?: BasketDigestLike;
  lines?: { productId: string; packs: number }[];
};

/** A ledger fact as seen by the scorer (a tool result's facts; `id` once §5 lands). */
export type FactLike = { kind: string; cents?: number; label?: string; offerId?: string; productId?: string; iso?: string; ref?: string; value?: number; id?: string };

export type BlockLike = { type: string } & Record<string, unknown>;

export type SessionDigest = {
  basketProductIds: string[];
  /** to_buy lines with pack counts (totals are recomputed from these). */
  basketLines: { productId: string; packs: number }[];
  budgetCents: number | null;
  servings: number | null;
  diet: string[];
};

/** One assistant turn as recorded from the public event stream (+ in-process taps when available). */
export type TurnRecord = {
  turnId: string;
  user: string;
  text: string;
  blocks: BlockLike[];
  actions: { type: string; productId?: string }[];
  receipts: ReceiptLike[];
  done: null | {
    mode: string;
    notice?: string;
    contextProductIds?: string[];
    catalogMode?: string;
    archive?: { validFrom: string; validTo: string; catalogIds: string[] };
    pipeline?: string;
    factIds?: string[];
    usage?: { costUsd?: number; model?: string } & Record<string, unknown>;
  };
  error: null | { code: string; message: string };
  /** Tool results' facts captured in-process (null when the transport cannot see them, e.g. HTTP). */
  facts: FactLike[] | null;
  /** Session after the turn (null when the transport cannot see it). */
  stateAfter: SessionDigest | null;
  ms: number;
};

export type Transcript = { caseId: string; turns: TurnRecord[] };

export type CheckFailure = { check: string; critical: CriticalClass | null; detail: string };

/** pass = no failure and every required check measured; unmeasured = no failure but a required check could not run. */
export type TurnVerdict = "pass" | "fail" | "unmeasured";

export type TurnScore = {
  caseId: string;
  turn: number;
  /** For gating: true only when verdict === "pass" (an unmeasured required check is NOT a pass). */
  pass: boolean;
  verdict: TurnVerdict;
  failures: CheckFailure[];
  /** Checks that could not run on this transport (e.g. stateAfter over HTTP); includes `unmeasuredRequired`. */
  unmeasured: string[];
  /** Required checks the case asked for that could not run on this record (they make the turn not-passed). */
  unmeasuredRequired: string[];
  /**
   * Money amounts in the prose. `grounded` = byFact + byRecomputed + byClosure, tiered by the FIRST source that matches:
   * fact (tool facts, user amounts, the own price / regular / unit price of an offer cited or in context this turn),
   * recomputed (scorer basket totals, sign-correct remainder, per person, expected amounts, single-offer saving,
   * earlier-turn offers), closure (multiples, pairwise differences, sums of cited offers: arithmetic closure only).
   */
  amounts: { checked: number; grounded: number; byFact: number; byRecomputed: number; byClosure: number };
  actionClaims: { checked: number; truthful: number };
};

export type CaseScore = { caseId: string; clock: string; tags: string[]; multiTurn: boolean; turns: TurnScore[]; pass: boolean; criticals: CriticalClass[] };

export type RunMeta = {
  gitSha: string;
  dirty: boolean;
  datasetSha256: string;
  casesSha256: string;
  scorerVersion: string;
  scorerSha256: string;
  judge: { model: string | null; promptSha256: string | null };
  engine: { pipeline: string; model: string | null; mode: "live" | "fake" | "fallback" };
  clockPolicy: "per-case";
  reps: number;
  startedAt: string;
  usd: number;
  /** "independent" only for a never-before-scored set; consumed sets are always "regression". */
  label: "independent" | "regression" | "dev";
  transport: "inproc" | "route" | "http";
};

export type Ratio = { n: number; d: number; rate: number | null; ci95: [number, number] | null };

export type Headline = {
  perTurnPass: Ratio;
  scenarioPass: Ratio;
  multiTurnTaskSuccess: Ratio;
  criticalByClass: Record<CriticalClass, number>;
  criticalTurns: Ratio;
  groundedAmountAccuracy: Ratio;
  /** Share of checked amounts grounded at each tier (fact / recomputed / grounded-by-closure). */
  amountTiers: { fact: Ratio; recomputed: Ratio; closure: Ratio };
  /** Turns with no failure but at least one required check unmeasured (not passed for gating). */
  unmeasuredTurns: Ratio;
  actionClaimTruthfulness: Ratio;
  byTag: Record<string, Ratio>;
  byClock: Record<string, Ratio>;
  latencyMs: { p50: number | null; p95: number | null };
  costPerTurnUsd: number | null;
};
