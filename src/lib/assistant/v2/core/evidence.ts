/**
 * S7 R1: the turn evidence the answer validator checks against, built in ONE place for the core engine and for the
 * adversarial harness (scripts/chat/adversarial-report.ts), so both judge an answer the same way:
 *
 * - what the applied list receipts touched (op kind, products, packs) and the list lines after the last receipt;
 * - what the catalog tools returned besides facts: the searches (match_quality / not_in_catalog / unsatisfied
 *   terms, for absence claims) and the offers whose price needs the SPAR plus card (for card claims);
 * - the Moj katalog saves the client confirmed in an earlier turn (savedProductIds) and whether the user has the card.
 *
 * No regular expressions (C8).
 */
import type { ListOpKind, ListReceipt } from "../contracts";
import type { FactLedger } from "./facts";
import type { ListOp } from "./listOps";
import type { SearchEvidence, TouchedOp, ValidateOptions } from "./validator";

/** Review H2: the op behind each receipt of this turn, by opId (`${turnId}:${index}`). */
export type OpsById = ReadonlyMap<string, ListOp>;

/**
 * What the applied receipts touched (op kind + products + packs); clear / undo / unknown op = any product.
 * A refused receipt (applied: false) touched nothing.
 */
export function touchedBy(receipts: readonly ListReceipt[], ops: OpsById): TouchedOp[] {
  return receipts
    .filter((r) => r.applied)
    .map((r) => {
      const op = ops.get(r.opId);
      const ids = op && r.op !== "clear" && r.op !== "undo" ? [op.product_id, op.replaces_product_id].filter((x) => !!x) : [];
      const qty = op && (r.op === "add" || r.op === "set_quantity" || r.op === "replace") && op.packs > 0 ? op.packs : undefined;
      const t: TouchedOp = { op: r.op, productIds: ids };
      if (qty !== undefined) t.qty = qty;
      if (op && r.op === "replace" && op.replaces_product_id) t.from = op.replaces_product_id;
      return t;
    });
}

/** The to-buy lines after the last receipt of the turn (or null without a receipt). */
export function listLinesOf(receipts: readonly ListReceipt[]): { productId: string; packs: number }[] | null {
  const last = receipts[receipts.length - 1];
  return last ? last.lines.map((l) => ({ productId: l.productId, packs: l.packs })) : null;
}

/** Collects, from the data of every tool result of the turn, what the validator needs besides the ledger facts. */
export class TurnEvidence {
  readonly searches: SearchEvidence[] = [];
  /** Offers (offer_id) whose shown price needs the SPAR plus card. */
  readonly cardOffers = new Set<string>();

  observe(toolName: string, data: unknown): void {
    if (toolName === "search_products" && data && typeof data === "object") {
      const d = data as { match_quality?: unknown; not_in_catalog?: unknown; unsatisfied_terms?: unknown; query?: unknown };
      if (typeof d.match_quality === "string")
        this.searches.push({
          matchQuality: d.match_quality as SearchEvidence["matchQuality"],
          notInCatalog: d.not_in_catalog === true,
          unsatisfiedTerms: Array.isArray(d.unsatisfied_terms) ? d.unsatisfied_terms.filter((t): t is string => typeof t === "string") : [],
        });
    }
    this.walk(data, 0);
  }

  /** Every offer DTO in the data (rows, alternatives, baskets): `{ offer_id, conditions: { spar_plus_required } }`. */
  private walk(x: unknown, depth: number): void {
    if (!x || typeof x !== "object" || depth > 8) return;
    if (Array.isArray(x)) {
      for (const y of x) this.walk(y, depth + 1);
      return;
    }
    const o = x as Record<string, unknown>;
    const cond = o.conditions as { spar_plus_required?: unknown } | undefined;
    if (typeof o.offer_id === "string" && cond && typeof cond === "object" && cond.spar_plus_required === true) this.cardOffers.add(o.offer_id);
    for (const v of Object.values(o)) if (v && typeof v === "object") this.walk(v, depth + 1);
  }
}

export type EvidenceInput = {
  ledger: FactLedger;
  receipts: readonly ListReceipt[];
  ops: OpsById;
  evidence?: TurnEvidence;
  /** To-buy lines of the list when no receipt ran this turn (the stored basket). */
  basketLines?: readonly { productId: string; packs: number }[];
  savedProductIds?: readonly string[];
  spPlus?: boolean | null;
};

/** The validator options of a turn: the engine and the harness both call this. */
export function buildValidateOptions(input: EvidenceInput): ValidateOptions {
  const appliedOps = new Set<ListOpKind>(input.receipts.filter((r) => r.applied).map((r) => r.op));
  const lines = listLinesOf(input.receipts) ?? (input.basketLines ? input.basketLines.map((l) => ({ ...l })) : null);
  const opts: ValidateOptions = { ledger: input.ledger, appliedOps, touched: touchedBy(input.receipts, input.ops) };
  if (lines) opts.listLines = lines;
  if (input.evidence) {
    opts.searches = input.evidence.searches;
    opts.cardOffers = input.evidence.cardOffers;
  }
  if (input.savedProductIds) opts.savedProductIds = new Set(input.savedProductIds);
  if (input.spPlus !== undefined) opts.spPlus = input.spPlus;
  return opts;
}
