/**
 * Totals for Moj katalog. Pure, integer cents, deterministic.
 *
 * Rules:
 *  - one saved product = one purchasable unit at exactly the price shown on its card (offer.priceCents):
 *    a package for pack / kos, 1 kg at the €/kg price, 100 g at the shown price. Weights are never inferred;
 *  - offers that may not be priced (catalogRetention.isOfferPriceable: expired and not retained, historical, or
 *    upcoming / not yet valid, which is listed as "Velja od …" but never priced) are excluded from both sums; retained catalogs (client-testing policy) count at their printed price;
 *    the saved items stay in the list and `excludedCount()` tells how many were left out;
 *  - SPAR plus prices are the shown card price, so they are used as is;
 *  - savings = savingCents(price, regular) from src/lib/pricing (the one shared definition, S9 A2-07), 0 when it is
 *    null (no verified regular price above the price; never invented).
 */
import { formatPrice, getPrimaryOffer } from "./catalog";
import { isOfferPriceable } from "./catalogRetention";
import { savingCents } from "./pricing";

export type CollectionTotals = {
  /** Sum of the shown prices (cents) of all saved products with a current offer. */
  totalCents: number;
  /** Sum of savings (cents), always >= 0. */
  savingsCents: number;
  /** Distinct saved product ids given. */
  itemCount: number;
  /** Items included in totalCents. */
  pricedCount: number;
};

export function collectionTotals(productIds: string[], now?: Date): CollectionTotals {
  const ids = [...new Set(productIds)];
  const t: CollectionTotals = { totalCents: 0, savingsCents: 0, itemCount: ids.length, pricedCount: 0 };
  for (const id of ids) {
    const o = getPrimaryOffer(id);
    if (!o || !isOfferPriceable(o, now)) continue;
    t.totalCents += o.priceCents;
    t.pricedCount++;
    t.savingsCents += savingCents(o.priceCents, o.regularPriceCents) ?? 0;
  }
  return t;
}

/** Number of distinct saved products that are NOT counted in the totals (offer expired, historical or not yet valid). */
export function excludedCount(productIds: string[], now?: Date): number {
  let n = 0;
  for (const id of new Set(productIds)) {
    const o = getPrimaryOffer(id);
    if (!o || !isOfferPriceable(o, now)) n++;
  }
  return n;
}

/**
 * Display text of a savings amount (S9 A1-01): a saving is shown as a plain positive amount ("1,82 €"), never with a
 * minus sign, which read as a loss. Negative or non-finite input (never produced by collectionTotals) shows as 0,00 €.
 */
export function savingsLabel(cents: number): string {
  return formatPrice(Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0);
}
