/**
 * Chat V2 shared contracts (owned by the principal architect; change only by agreement).
 *
 * Layering:
 *   src/lib/catalog/repository.ts   CatalogRepository  (identity, offers, validity, placements — no I/O beyond the JSON today)
 *   src/lib/search/*                Search V2           (query parsing + ranking; pure)
 *   src/lib/pricing/*               integer-cent math   (pure)
 *   src/lib/assistant/v2/tools/*    typed tools         (zod in/out, ToolResult envelope, ledger facts)
 *   src/lib/assistant/v2/*          orchestrator, state, ledger, validator, prompt, stream
 *   src/app/api/chat/v2/route.ts    SSE route (dev-only flag)
 *   evals/*                         benchmark + runner (uses ChatEngine below)
 *
 * Rules: money is integer EUR cents; "today" is Europe/Ljubljana and injected (`asOf`); a missing fact is
 * `unavailable`, never estimated; userId / conversationId are never tool parameters.
 */

// ---------------------------------------------------------------- tools

export type ToolErrorCode = "not_found" | "invalid_input" | "unavailable" | "not_permitted" | "conflict" | "timeout";

/** Server-injected context of one tool call. The model can never set any of these. */
export type ToolContext = {
  userId: string;
  conversationId: string;
  turnId: string;
  /** ISO date (Europe/Ljubljana) used for every validity decision in this turn. */
  asOf: string;
  /** SPAR plus card: true = has it, false = does not, null = not selected (unknown). */
  spPlus: boolean | null;
  savedProductIds: readonly string[];
};

/** One verifiable fact produced by a tool. The validator only accepts prose numbers that match a fact. */
/** S7 §5: `id` is stable and unique within one turn (assigned by the core ledger; legacy facts may omit it). */
export type LedgerFact = (
  | { kind: "price"; productId: string; offerId: string; cents: number; label: "price" | "regular" | "unit"; per?: "kg" | "l" | "pack" | "kos" | "100g" }
  | { kind: "percent"; productId: string; offerId: string; value: number }
  | {
      kind: "total";
      ref: string;
      cents: number;
      label:
        | "total"
        | "regular_total"
        | "savings"
        | "line"
        | "budget"
        | "difference"
        | "total_with_card"
        | "total_without_card"
        | "remaining_budget"
        | "cost_per_person"
        | "delta_if_replace"
        | "pairwise_difference"
        | "cost_of_used_portion";
    }
  | { kind: "date"; ref: string; iso: string; label: "valid_from" | "valid_to" | "as_of" }
  | { kind: "quantity"; productId: string; amount: number; unit: string; label?: "needed" | "packs" | "leftover" }
  | { kind: "count"; ref: string; value: number }
  | { kind: "page"; productId: string; catalogId: string; pdfPageNumber: number; printedPageLabel: string | null }
) & { id?: string };

/**
 * Catalog mode of a result / turn. "archive" = no catalog is valid on `asOf`; any offer returned comes from the most
 * recent expired catalogs, is marked status "expired" and must never be presented as a current offer.
 */
export type CatalogMode = "current" | "archive";
/** Validity window of the archived catalogs an archive-mode answer draws on (ISO dates, Europe/Ljubljana). */
export type ArchiveWindow = { validFrom: string; validTo: string; catalogIds: string[] };

export type ToolOk<T> = { ok: true; asOf: string; source: string; data: T; facts: LedgerFact[]; productIds: string[]; offerIds: string[]; catalogMode?: CatalogMode; archive?: ArchiveWindow };
export type ToolErr = { ok: false; asOf: string; code: ToolErrorCode; message: string; hint?: unknown; catalogMode?: CatalogMode; archive?: ArchiveWindow };
export type ToolResult<T> = ToolOk<T> | ToolErr;

export type ToolName =
  | "search_products"
  | "get_product_details"
  | "get_active_offers"
  | "compare_products"
  | "find_alternatives"
  | "price_basket"
  | "get_catalog_location"
  | "find_recipes"
  | "update_session"
  | "list_ops"
  | "calculate";

export type ToolDefinition<I = unknown, O = unknown> = {
  name: ToolName;
  description: string;
  /** Description sent on the core pipeline surface when it differs; the legacy surface always sends `description` (C1). */
  coreDescription?: string;
  /** JSON Schema for the Anthropic `input_schema` (strict: additionalProperties false, all required). */
  inputSchema: Record<string, unknown>;
  /** zod parse of the raw model input; returns invalid_input on failure. */
  parse: (raw: unknown) => { ok: true; value: I } | { ok: false; message: string };
  /** Takes the raw (validated) model input and parses it itself; parse()'s output is not always valid input again. */
  run: (input: I, ctx: ToolContext) => Promise<ToolResult<O>> | ToolResult<O>;
};

// ---------------------------------------------------------------- session state (C3)

export type Referent = { ordinal: number; productId: string; offerId: string; turn: number };

export type SessionState = {
  v: number;
  goal: { kind: "product_search" | "price_check" | "comparison" | "meal_plan" | "list_edit" | "other"; summary: string } | null;
  constraints: {
    budgetCents?: number;
    servings?: number;
    diet?: ("vegetarian" | "vegan" | "lactose_free" | "gluten_free" | "organic")[];
    excludeTerms?: string[];
    excludeProductIds?: string[];
    preferLargerPack?: boolean;
    banner?: "spar" | "interspar" | "despar" | "spar-online";
  };
  /** lastOffset = index of the next search result not yet shown for lastQuery. `seen` = every product shown on the
   *  current topic (newest last), so "pokaži še" never repeats one from an earlier turn. */
  referents: { shown: Referent[]; focusProductId?: string; lastQuery?: string; lastOffset?: number; seen?: string[] };
  /** Written by the engine from price_basket lines (quantity / total follow-ups). */
  /** `item` = the user's own word for a line of a list they composed ("mleko"), so "vzamem sveže mleko" refines it. */
  basket: {
    lines: { n: number; productId: string; packs: number; status: "to_buy" | "have_at_home" | "removed"; item?: string }[];
    /** The session budget the list was last priced against (survives a topic change; cleared by "cena ni pomembna"). */
    budgetCents?: number;
    /** price_basket's total of the to_buy lines at the last pricing (never computed by the model). */
    totalCents?: number;
    /** Line (n) added or changed last: "tega ne rabim" / "raje 3" refer to it when no product is named. */
    lastN?: number;
  } | null;
  summary: string;
  /** Retention policy: the client-testing notice was already shown in this conversation (shown at most once). */
  retentionNoticeShown?: boolean;
  /** S7 §5 state v3 (core pipeline). Absent on v2 state; `v` above stays the CAS version counter. */
  schema?: 3;
  /** Bounded log of applied list ops (newest last); replay key = turnId + op index. */
  opLog?: OpLogEntry[];
  /** Basket snapshot restorable by the next `undo` (the state before the last applied mutating turn). */
  pendingUndo?: { turnId: string; basket: SessionState["basket"] } | null;
  /** Receipts of the last turn that ran list ops (a replayed turnId returns these unchanged). */
  lastReceipts?: ListReceipt[];
};

/** S7 §5.3: a digest of the basket (to_buy lines) before / after an op. `sha` = hex digest of the canonical lines. */
export type BasketDigest = { lineCount: number; packCount: number; sha: string };

export type ListOpKind = "add" | "remove" | "replace" | "set_quantity" | "mark_have" | "clear" | "undo";

/** S7 §5.3. The model may claim a list change only from an `applied: true` receipt of this turn. */
export type ListReceipt = {
  opId: string;
  turnId: string;
  op: ListOpKind;
  applied: boolean;
  reason?: string;
  before: BasketDigest;
  after: BasketDigest;
  lines: { productId: string; packs: number }[];
};

/** One applied (or refused) list op kept for idempotent replay; `receipt.opId` = `${turnId}:${index}`. */
export type OpLogEntry = { turnId: string; index: number; receipt: ListReceipt; /** Hash of the op that produced the receipt (review M3); absent in entries written before it. */ opHash?: string };

/** Storage of SessionState, always keyed by authenticated userId + conversationId. */
export interface SessionStore {
  get(userId: string, conversationId: string): Promise<SessionState | null>;
  put(userId: string, conversationId: string, state: SessionState, expectedV: number | null): Promise<"ok" | "conflict">;
  delete(userId: string, conversationId: string): Promise<void>;
}

// ---------------------------------------------------------------- engine (C1, used by the route and by evals)

export type EngineTurnInput = {
  userId: string;
  conversationId: string;
  turnId: string;
  text: string;
  /** Prior turns, oldest first (text only; state carries the structure). */
  history: { role: "user" | "assistant"; text: string }[];
  /** SPAR plus card: true = has it, false = does not, null = not selected (unknown). */
  spPlus: boolean | null;
  savedProductIds: string[];
  /** Injected clock for tests/evals; defaults to new Date(). */
  now?: Date;
  /**
   * Aborted when the browser goes away. Core pipeline (review H1): the core engine stops before its next model call,
   * tool call and commit, and an aborted turn commits nothing. Legacy engine (S9 A2-02): only the model call is linked
   * to it (the call in flight is cancelled, no further model call starts); everything else runs as before.
   */
  signal?: AbortSignal;
  /**
   * S7 FINAL (C4): the opted-in user's saved preferences, core pipeline only, absent when personalization is off (build
   * flag or user opt-in). Unverified context: it only orders products that already satisfy the message. The frozen
   * legacy engine never receives it.
   */
  personalHints?: CorePersonalHints | null;
};

/**
 * The part of Lead 3's `ChatPersonalizationHints` (src/lib/personalization/chatContext.ts) the core prompt uses; that
 * type is structurally assignable to this one. Dietary and store hints are left out on purpose: the chat never adds a
 * constraint the user did not state in the conversation, and the core makes no store claims.
 */
export type CorePersonalHints = {
  categories: readonly { label: string; source: "explicit" | "inferred" }[];
  brands: readonly { name: string; source: "explicit" | "inferred" }[];
  dislikes: { categories: readonly string[]; brands: readonly string[] };
  rejectedProductIds: readonly string[];
  priceSensitivity: string | null;
  discountInterest: "da" | "ne" | null;
};

/** Streamed events (SSE `event:` names). Blocks reuse the existing MessageBlock union of src/lib/types.ts. */
export type EngineEvent =
  | { type: "status"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "block"; block: import("@/lib/types").MessageBlock }
  | { type: "action"; action: import("@/lib/types").ChatAction }
  | { type: "tool"; name: ToolName; ok: boolean; ms: number }
  | { type: "receipt"; receipt: ListReceipt }
  | {
      type: "done";
      mode: "live" | "fallback";
      notice?: string;
      contextProductIds: string[];
      usage?: EngineUsage;
      catalogMode?: CatalogMode;
      archive?: ArchiveWindow;
      pipeline?: "legacy" | "core";
      factIds?: string[];
    }
  | { type: "error"; code: "bad_request" | "rate_limited" | "server_error"; message: string };

/**
 * `model` is the turn's most expensive model (a cost estimate from the totals is then an upper bound); `byModel` splits
 * the tokens and list-price cost per model, and `costUsd` is their exact sum (S5 Change 8: routed turns mix models).
 */
export type EngineUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  iterations: number;
  toolCalls: number;
  ms: number;
  costUsd?: number;
  byModel?: Record<string, { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }>;
};

export interface ChatEngine {
  readonly id: "v1" | "v2";
  run(input: EngineTurnInput): AsyncIterable<EngineEvent>;
}
