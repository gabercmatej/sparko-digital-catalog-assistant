/**
 * S7 core pipeline — session state v3 (C6).
 *
 * Stored state is zod-validated on every read. A v2 state (no `schema`) migrates to v3 by adding the empty op log,
 * undo slot and receipts; everything else is kept, so the legacy pipeline can still read a v3 state (it ignores the
 * new fields). A state that does not validate is never "repaired" field by field: the turn starts from an empty v3
 * state and the user sees one notice. The state stays in the existing session key space and TTL (no new storage).
 */
import { z } from "zod";
import type { ListReceipt, OpLogEntry, SessionState } from "../contracts";

/** Bounds of the v3 additions (a long conversation never grows the stored state without limit). */
export const MAX_OP_LOG = 64;
export const MAX_RECEIPTS = 20;
export const MAX_LINES = 100;

export const CORRUPT_STATE_NOTICE = "Shranjenega stanja tega pogovora ni bilo mogoče prebrati, zato začenjam na novo: nakupovalni seznam in nastavitve iz tega pogovora so ponastavljeni.";

const cents = z.number().int().min(0).max(100_000_000);
const id = z.string().min(1).max(300);

const lineSchema = z.object({
  n: z.number().int().min(0).max(10_000),
  productId: id,
  packs: z.number().int().min(1).max(999),
  status: z.enum(["to_buy", "have_at_home", "removed"]),
  item: z.string().max(300).optional(),
});

export const basketSchema = z
  .object({
    lines: z.array(lineSchema).max(MAX_LINES),
    budgetCents: cents.optional(),
    totalCents: cents.optional(),
    lastN: z.number().int().min(0).optional(),
  })
  .nullable();

const digestSchema = z.object({ lineCount: z.number().int().min(0), packCount: z.number().int().min(0), sha: z.string().max(128) });

const receiptSchema = z.object({
  opId: z.string().max(400),
  turnId: z.string().max(300),
  op: z.enum(["add", "remove", "replace", "set_quantity", "mark_have", "clear", "undo"]),
  applied: z.boolean(),
  reason: z.string().max(200).optional(),
  before: digestSchema,
  after: digestSchema,
  lines: z.array(z.object({ productId: id, packs: z.number().int().min(1).max(999) })).max(MAX_LINES),
});

const referentSchema = z.object({ ordinal: z.number().int(), productId: id, offerId: id, turn: z.number().int() });

export const stateSchema = z.looseObject({
  v: z.number().int().min(0),
  goal: z.object({ kind: z.enum(["product_search", "price_check", "comparison", "meal_plan", "list_edit", "other"]), summary: z.string().max(2000) }).nullable(),
  constraints: z.looseObject({
    budgetCents: cents.optional(),
    servings: z.number().int().min(1).max(100).optional(),
    diet: z.array(z.enum(["vegetarian", "vegan", "lactose_free", "gluten_free", "organic"])).optional(),
    excludeTerms: z.array(z.string().max(200)).max(50).optional(),
    excludeProductIds: z.array(id).max(200).optional(),
    preferLargerPack: z.boolean().optional(),
    banner: z.enum(["spar", "interspar", "despar", "spar-online"]).optional(),
  }),
  referents: z.looseObject({
    shown: z.array(referentSchema).max(200),
    focusProductId: z.string().optional(),
    lastQuery: z.string().optional(),
    lastOffset: z.number().int().optional(),
    seen: z.array(z.string()).optional(),
  }),
  basket: basketSchema,
  summary: z.string().max(10_000),
  retentionNoticeShown: z.boolean().optional(),
  schema: z.literal(3).optional(),
  opLog: z.array(z.object({ turnId: z.string().max(300), index: z.number().int().min(0), receipt: receiptSchema, opHash: z.string().max(64).optional() })).optional(),
  pendingUndo: z.object({ turnId: z.string().max(300), basket: basketSchema }).nullable().optional(),
  lastReceipts: z.array(receiptSchema).optional(),
});

/** A state v3 with every v3 field present. */
export type StateV3 = SessionState & { schema: 3; opLog: OpLogEntry[]; pendingUndo: { turnId: string; basket: SessionState["basket"] } | null; lastReceipts: ListReceipt[] };

export function emptyStateV3(): StateV3 {
  return { v: 0, goal: null, constraints: {}, referents: { shown: [] }, basket: null, summary: "", schema: 3, opLog: [], pendingUndo: null, lastReceipts: [] };
}

export type ReadResult = {
  state: StateV3;
  /** The `v` the store holds now (CAS expectation); null = nothing stored. */
  expectedV: number | null;
  /** The stored value is unreadable and has no usable `v`: the commit deletes it before writing (put with null). */
  deleteFirst: boolean;
  migrated: boolean;
  /** The stored state failed validation: the turn starts empty and shows CORRUPT_STATE_NOTICE once. */
  reset: boolean;
};

/** Trim the v3 bounds (newest kept). */
export function bounded(s: StateV3): StateV3 {
  return {
    ...s,
    opLog: s.opLog.length > MAX_OP_LOG ? s.opLog.slice(-MAX_OP_LOG) : s.opLog,
    lastReceipts: s.lastReceipts.length > MAX_RECEIPTS ? s.lastReceipts.slice(-MAX_RECEIPTS) : s.lastReceipts,
  };
}

/** Validating reader: v3 as is, v2 migrated, anything else a safe reset. Never throws. */
export function readStateV3(raw: unknown): ReadResult {
  if (raw === null || raw === undefined) return { state: emptyStateV3(), expectedV: null, deleteFirst: false, migrated: false, reset: false };
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) {
    const v = raw && typeof raw === "object" ? (raw as { v?: unknown }).v : undefined;
    const usableV = typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
    return { state: { ...emptyStateV3(), v: usableV ?? 0 }, expectedV: usableV, deleteFirst: usableV === null, migrated: false, reset: true };
  }
  const s = structuredClone(parsed.data) as unknown as SessionState;
  const migrated = s.schema !== 3;
  const state: StateV3 = bounded({
    ...s,
    schema: 3,
    opLog: s.opLog ?? [],
    pendingUndo: s.pendingUndo ?? null,
    lastReceipts: s.lastReceipts ?? [],
  });
  return { state, expectedV: s.v, deleteFirst: false, migrated, reset: false };
}

/** Validates a state before it is written (the core never stores what it could not read back). */
export function isValidState(s: unknown): boolean {
  return stateSchema.safeParse(s).success;
}
