/**
 * S7 core pipeline — `list_ops`: the only way the core changes the user's shopping list (C4).
 *
 * Every op returns one ListReceipt (applied or refused, with the basket digest before / after). The pure function
 * `applyListOps` is idempotent per (turnId, op index): an op already in the op log returns its stored receipt and
 * changes nothing, so a retried turn (same turnId) never applies twice. The log entry also stores a hash of the op; a
 * different op under the same key is refused (`replay_mismatch`) instead of answered with the other op's receipt. `undo` restores the basket as it was before
 * the last turn that changed it, byte for byte.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { BasketDigest, ListOpKind, ListReceipt, SessionState, ToolContext, ToolDefinition, ToolResult } from "../contracts";
import type { CatalogRepository } from "@/lib/catalog/repository";
import { err, pickOffer } from "../tools/common";
import { s } from "../tools/schema";
import { bounded, MAX_LINES, type StateV3 } from "./stateV3";

export const LIST_OPS: readonly ListOpKind[] = ["add", "remove", "replace", "set_quantity", "mark_have", "clear", "undo"];
export const MAX_OPS_PER_CALL = 20;
export const MAX_PACKS = 99;

export type ListOp = { op: ListOpKind; product_id: string; replaces_product_id: string; packs: number };
type Basket = NonNullable<SessionState["basket"]>;
type Line = Basket["lines"][number];

// ---------------------------------------------------------------- digest

/** Canonical form of the to_buy lines: sorted by product id, then line number. */
function toBuy(basket: SessionState["basket"]): Line[] {
  return (basket?.lines ?? []).filter((l) => l.status === "to_buy").sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : a.n - b.n));
}

export function digest(basket: SessionState["basket"]): BasketDigest {
  const lines = toBuy(basket);
  const canonical = JSON.stringify(lines.map((l) => [l.productId, l.packs]));
  return { lineCount: lines.length, packCount: lines.reduce((s, l) => s + l.packs, 0), sha: createHash("sha256").update(canonical).digest("hex").slice(0, 32) };
}

function receiptLines(basket: SessionState["basket"]): { productId: string; packs: number }[] {
  return toBuy(basket).map((l) => ({ productId: l.productId, packs: l.packs }));
}

// ---------------------------------------------------------------- pure apply

/** Stable hash of one op (all four fields), stored with its op-log entry (review M3). */
export function opHash(op: ListOp): string {
  return createHash("sha256").update(JSON.stringify([op.op, op.product_id, op.replaces_product_id, op.packs])).digest("hex").slice(0, 32);
}

export type ApplyResult = { state: StateV3; receipts: ListReceipt[] };

/**
 * Applies ops `ops[i]` with replay keys (turnId, startIndex + i). `known(productId)` says whether a product may be put
 * in the list (resolved by the caller from the catalog). Pure: the input state is not mutated.
 */
export function applyListOps(input: StateV3, turnId: string, startIndex: number, ops: readonly ListOp[], known: (productId: string) => boolean): ApplyResult {
  let state: StateV3 = structuredClone(input);
  const receipts: ListReceipt[] = [];
  ops.forEach((op, i) => {
    const index = startIndex + i;
    const hash = opHash(op);
    const replay = state.opLog.find((e) => e.turnId === turnId && e.index === index);
    if (replay && replay.opHash !== undefined && replay.opHash !== hash) {
      // Same replay key, different op: never hand back the other op's receipt, never apply. Not logged (the key is taken).
      const now = digest(state.basket);
      receipts.push({ opId: `${turnId}:${index}`, turnId, op: op.op, applied: false, reason: "replay_mismatch", before: now, after: now, lines: receiptLines(state.basket) });
      return;
    }
    if (replay) {
      receipts.push(structuredClone(replay.receipt));
      return;
    }
    const before = state.basket;
    const outcome = applyOne(state, turnId, op, known);
    const receipt: ListReceipt = {
      opId: `${turnId}:${index}`,
      turnId,
      op: op.op,
      applied: outcome.applied,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      before: digest(before),
      after: digest(outcome.applied ? outcome.basket : before),
      lines: receiptLines(outcome.applied ? outcome.basket : before),
    };
    if (outcome.applied) {
      const pendingUndo =
        op.op === "undo" ? null : state.pendingUndo && state.pendingUndo.turnId === turnId ? state.pendingUndo : { turnId, basket: structuredClone(before) };
      state = { ...state, basket: outcome.basket, pendingUndo };
    }
    state = { ...state, opLog: [...state.opLog, { turnId, index, receipt, opHash: hash }] };
    receipts.push(receipt);
  });
  const lastReceipts = receipts.length ? [...state.lastReceipts.filter((r) => r.turnId !== turnId), ...receipts] : state.lastReceipts;
  return { state: bounded({ ...state, lastReceipts }), receipts };
}

type Outcome = { applied: true; basket: Basket | null; reason?: undefined } | { applied: false; reason: string; basket?: undefined };

function refuse(reason: string): Outcome {
  return { applied: false, reason };
}

function findLine(basket: Basket | null, productId: string, statuses: readonly Line["status"][]): Line | undefined {
  if (!basket) return undefined;
  const pid = productId || basket.lines.find((l) => l.n === basket.lastN)?.productId || "";
  return basket.lines.find((l) => l.productId === pid && statuses.includes(l.status));
}

/** Drops the oldest removed lines until the basket holds at most MAX_LINES lines (review L1). */
function pruneRemoved(b: Basket): void {
  const excess = b.lines.length - MAX_LINES;
  if (excess <= 0) return;
  const drop = new Set(b.lines.filter((l) => l.status === "removed").sort((x, y) => x.n - y.n).slice(0, excess).map((l) => l.n));
  b.lines = b.lines.filter((l) => !drop.has(l.n));
}

function applyOne(state: StateV3, turnId: string, op: ListOp, known: (productId: string) => boolean): Outcome {
  const basket: Basket | null = state.basket ? structuredClone(state.basket) : null;
  const nextN = () => (basket?.lines.reduce((m, l) => Math.max(m, l.n), 0) ?? 0) + 1;
  const packs = op.packs > 0 ? op.packs : 1;
  if (op.packs < 0 || op.packs > MAX_PACKS) return refuse("invalid_packs");
  switch (op.op) {
    case "add":
    case "mark_have": {
      const status: Line["status"] = op.op === "add" ? "to_buy" : "have_at_home";
      if (op.op === "mark_have" && !op.product_id) {
        const line = findLine(basket, "", ["to_buy"]);
        if (!line || !basket) return refuse("not_in_list");
        line.status = "have_at_home";
        return { applied: true, basket };
      }
      if (!op.product_id) return refuse("missing_product");
      if (!known(op.product_id)) return refuse("unknown_product");
      const b: Basket = basket ?? { lines: [] };
      const line = b.lines.find((l) => l.productId === op.product_id);
      if (line) {
        if (op.op === "add" && line.status === "to_buy") line.packs = Math.min(MAX_PACKS, line.packs + packs);
        else if (op.op === "add") Object.assign(line, { status, packs });
        else line.status = status;
        b.lastN = line.n;
      } else {
        const n = nextN();
        b.lines.push({ n, productId: op.product_id, packs, status });
        b.lastN = n;
      }
      // Only live lines count toward the limit; removed lines are history and the oldest are dropped to make room
      // (the stored schema caps all lines at MAX_LINES, so the state would otherwise become unwritable).
      if (b.lines.filter((l) => l.status !== "removed").length > MAX_LINES) return refuse("list_full");
      pruneRemoved(b);
      return { applied: true, basket: b };
    }
    case "remove": {
      const line = findLine(basket, op.product_id, ["to_buy", "have_at_home"]);
      if (!line || !basket) return refuse("not_in_list");
      line.status = "removed";
      return { applied: true, basket };
    }
    case "set_quantity": {
      if (op.packs < 1) return refuse("invalid_packs");
      const line = findLine(basket, op.product_id, ["to_buy", "have_at_home"]);
      if (!line || !basket) return refuse("not_in_list");
      line.packs = op.packs;
      line.status = "to_buy";
      basket.lastN = line.n;
      return { applied: true, basket };
    }
    case "replace": {
      if (!op.product_id) return refuse("missing_product");
      if (!known(op.product_id)) return refuse("unknown_product");
      const line = findLine(basket, op.replaces_product_id, ["to_buy", "have_at_home"]);
      if (!line || !basket) return refuse("not_in_list");
      if (line.productId === op.product_id) return refuse("same_product");
      const existing = basket.lines.find((l) => l.productId === op.product_id && l !== line);
      if (existing) {
        existing.status = "to_buy";
        existing.packs = line.packs;
        line.status = "removed";
        basket.lastN = existing.n;
      } else {
        line.productId = op.product_id;
        line.status = "to_buy";
        delete line.item;
        basket.lastN = line.n;
      }
      return { applied: true, basket };
    }
    case "clear": {
      const lines = basket?.lines.filter((l) => l.status === "to_buy") ?? [];
      if (!lines.length || !basket) return refuse("empty_list");
      for (const l of lines) l.status = "removed";
      return { applied: true, basket };
    }
    case "undo": {
      if (!state.pendingUndo) return refuse("nothing_to_undo");
      void turnId;
      return { applied: true, basket: structuredClone(state.pendingUndo.basket) };
    }
  }
}

// ---------------------------------------------------------------- tool

const opZod = z.strictObject({
  op: z.enum(LIST_OPS as [ListOpKind, ...ListOpKind[]]),
  product_id: z.string().trim().max(300),
  replaces_product_id: z.string().trim().max(300),
  packs: z.int().min(0).max(MAX_PACKS),
});
const listOpsZod = z.strictObject({ ops: z.array(opZod).min(1).max(MAX_OPS_PER_CALL) });

const inputSchema = s.object({
  ops: s.array(
    s.object({
      op: s.enumOf(LIST_OPS, "add = put a product on the list; remove; replace = swap a line for another product; set_quantity = number of packs; mark_have = user already has it at home; clear = empty the list; undo = revert the last list change."),
      product_id: s.string("Catalog product id from a tool result. add/replace: the product that goes on the list. remove/set_quantity/mark_have: the line's product; empty string = the line changed last."),
      replaces_product_id: s.string("replace only: product id of the list line being replaced; empty string = the line changed last. Otherwise empty string."),
      packs: s.int("Packs (1-99) for add / set_quantity; 0 = default (1)."),
    }),
    "1-20 ops, applied in order.",
  ),
});

export type ListOpsData = { receipts: ListReceipt[]; list: { product_id: string; name: string; packs: number; status: string }[] };

/** Session handle the core engine gives the tool: read the working state, set it, and count this turn's ops. */
export type CoreStateHandle = { get(): StateV3; set(next: StateV3): void; nextOpIndex(count: number): number };

export function createListOpsTool(handle: CoreStateHandle, repo: CatalogRepository, onApplied?: (ops: ListOp[], startIndex: number, knownIds: ReadonlySet<string>) => void): ToolDefinition<z.output<typeof listOpsZod>, ListOpsData> {
  return {
    name: "list_ops",
    description:
      "Change the user's shopping list (the list shown in the state). Every op returns a receipt; tell the user only what a receipt with applied=true did. Never use it for Moj katalog (that is the ⟦save:…⟧ directive).",
    inputSchema,
    parse: (raw) => {
      const r = listOpsZod.safeParse(raw);
      return r.success ? { ok: true, value: r.data } : { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    },
    run: async (input, ctx: ToolContext): Promise<ToolResult<ListOpsData>> => {
      const parsed = listOpsZod.safeParse(input);
      if (!parsed.success) return err(ctx, "invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
      const ops: ListOp[] = parsed.data.ops.map((o) => ({ ...o }));
      const ids = [...new Set(ops.map((o) => o.product_id).filter(Boolean))];
      const knownIds = new Set<string>();
      for (const pid of ids) if ((await repo.getProduct(pid)) && (await pickOffer(repo, pid, ctx.asOf, false))) knownIds.add(pid);
      const start = handle.nextOpIndex(ops.length);
      const { state, receipts } = applyListOps(handle.get(), ctx.turnId, start, ops, (pid) => knownIds.has(pid));
      handle.set(state);
      onApplied?.(ops, start, knownIds);
      const list = [];
      for (const l of state.basket?.lines ?? []) {
        if (l.status === "removed") continue;
        list.push({ product_id: l.productId, name: (await repo.getProduct(l.productId))?.name ?? l.productId, packs: l.packs, status: l.status });
      }
      const productIds = [...new Set([...ids, ...list.map((l) => l.product_id)])];
      return {
        ok: true,
        asOf: ctx.asOf,
        source: "session:list",
        data: { receipts, list },
        facts: list.map((l) => ({ kind: "quantity" as const, productId: l.product_id, amount: l.packs, unit: "pack", label: "packs" as const })),
        productIds,
        offerIds: [],
      };
    },
  };
}
