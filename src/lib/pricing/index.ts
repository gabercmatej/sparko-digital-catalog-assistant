/**
 * Chat V2 pricing (B3b): integer-cent math only. Every amount is an integer number of EUR cents; nothing is
 * estimated — when a value cannot be derived exactly from catalog data it is null / unpriced with a reason.
 */
import type { Offer, Product } from "@/lib/types";

// ---------------------------------------------------------------- formatting

/** 199 → "1,99 €", 123456 → "1.234,56 €", -50 → "-0,50 €" (Slovenian notation). */
export function formatEur(cents: number): string {
  if (!Number.isInteger(cents)) throw new RangeError(`cents must be an integer, got ${cents}`);
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const euros = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${euros},${String(abs % 100).padStart(2, "0")} €`;
}

// ---------------------------------------------------------------- unit price

export type UnitPrice = { cents: number; per: "kg" | "l"; basis: "printed" | "computed" };

/** Base content of a product: grams (mass) or millilitres (volume); null for piece counts / unknown. */
export function productContent(product: Pick<Product, "quantity">): { amount: number; dim: "mass" | "volume" } | null {
  const q = product.quantity;
  if (!q || q.amount <= 0) return null;
  switch (q.unit) {
    case "g":
      return { amount: q.amount, dim: "mass" };
    case "kg":
      return { amount: q.amount * 1000, dim: "mass" };
    case "ml":
      return { amount: q.amount, dim: "volume" };
    case "l":
      return { amount: q.amount * 1000, dim: "volume" };
    default:
      return null;
  }
}

/**
 * Price per kg / l: printed when the leaflet prints it (or the offer itself is priced per kg), otherwise computed
 * from the pack price and the pack content (rounded to whole cents). Null for piece goods.
 */
export function unitPrice(offer: Pick<Offer, "priceCents" | "priceUnit" | "unitPrice">, product: Pick<Product, "quantity">): UnitPrice | null {
  if (offer.unitPrice) return { cents: offer.unitPrice.cents, per: offer.unitPrice.per, basis: "printed" };
  if (offer.priceUnit === "kg") return { cents: offer.priceCents, per: "kg", basis: "printed" };
  if (offer.priceUnit === "100g") return { cents: offer.priceCents * 10, per: "kg", basis: "computed" };
  if (offer.priceUnit === "kos") return null;
  const c = productContent(product);
  if (!c) return null;
  return { cents: Math.round((offer.priceCents * 1000) / c.amount), per: c.dim === "mass" ? "kg" : "l", basis: "computed" };
}

/**
 * Price per kg / l / piece derived from an exactly known pack (count of pieces or content), for offers without a
 * printed or computed unit price. basis "derived": the leaflet does not print it. Null when the pack is a range,
 * approximate or unknown (never derive from a guess).
 */
export type DerivedUnitPrice = { cents: number; per: "kg" | "l" | "kos"; basis: "derived"; count: number };
export type ExactPack = { unit: "g" | "ml" | "kos"; total: number; approx: boolean; range: unknown };

export function derivedUnitPrice(offer: Pick<Offer, "priceCents" | "priceUnit" | "unitPrice">, product: Pick<Product, "quantity">, pack: ExactPack | null): DerivedUnitPrice | null {
  if (unitPrice(offer, product)) return null;
  if (offer.priceUnit === "kos") return { cents: offer.priceCents, per: "kos", basis: "derived", count: 1 };
  if (offer.priceUnit !== "pack" || !pack || pack.approx || pack.range || !(pack.total > 0)) return null;
  if (pack.unit === "kos") return { cents: Math.round(offer.priceCents / pack.total), per: "kos", basis: "derived", count: pack.total };
  return { cents: Math.round((offer.priceCents * 1000) / pack.total), per: pack.unit === "g" ? "kg" : "l", basis: "derived", count: 1 };
}

// ---------------------------------------------------------------- lines and baskets

export type PricedLine = {
  priced: true;
  packs: number;
  /** Price of one pack (for weight-priced offers: of one pack of the stated weight). */
  unitCents: number;
  lineCents: number;
  /** Null when the regular price is not verified. */
  regularLineCents: number | null;
  /** "computed" when the pack price was derived from a per-kg / per-100 g price and the stated weight. */
  basis: "printed" | "computed";
};
export type UnpricedLine = { priced: false; packs: number; reason: "weight_priced_unknown_weight" | "invalid_packs" };
export type LinePrice = PricedLine | UnpricedLine;

/** Pack price of an offer (cents), or null when the offer is priced by weight and the pack weight is unknown. */
export function packPrice(offer: Pick<Offer, "priceCents" | "priceUnit">, product: Pick<Product, "quantity">, cents = offer.priceCents): { cents: number; basis: "printed" | "computed" } | null {
  if (offer.priceUnit === "pack" || offer.priceUnit === "kos") return { cents, basis: "printed" };
  const c = productContent(product);
  if (!c || c.dim !== "mass") return null;
  const factor = offer.priceUnit === "kg" ? c.amount / 1000 : c.amount / 100;
  return { cents: Math.round(cents * factor), basis: "computed" };
}

/** Line total for whole packs. Regular line is null when the regular price is missing. */
export function linePrice(offer: Pick<Offer, "priceCents" | "priceUnit" | "regularPriceCents">, product: Pick<Product, "quantity">, packs: number): LinePrice {
  if (!Number.isInteger(packs) || packs < 1) return { priced: false, packs, reason: "invalid_packs" };
  const pp = packPrice(offer, product);
  if (!pp) return { priced: false, packs, reason: "weight_priced_unknown_weight" };
  const reg = offer.regularPriceCents === null ? null : packPrice(offer, product, offer.regularPriceCents);
  return { priced: true, packs, unitCents: pp.cents, lineCents: pp.cents * packs, regularLineCents: reg ? reg.cents * packs : null, basis: pp.basis };
}

/**
 * S9 A2-07: THE definition of a saving, shared by Moj katalog (src/lib/savings.ts), the basket / recipe tools and
 * active_offers. regular − price in integer cents, or null when the regular price is unknown (null / not a finite
 * number) or not above the price. Never negative, never invented. scripts/validate-data.ts already rejects offers
 * whose regular price is not above the price, so on valid data this equals the old unclamped `regular − price`.
 */
export function savingCents(priceCents: number, regularCents: number | null | undefined): number | null {
  if (typeof regularCents !== "number" || !Number.isFinite(regularCents) || regularCents <= priceCents) return null;
  return regularCents - priceCents;
}

export type BasketTotals = {
  totalCents: number;
  /** Null when any priced line lacks a regular price (never partially summed). */
  regularTotalCents: number | null;
  /** Sum of the per-line savings (savingCents), null when regularTotalCents is null; a line whose regular is not above its price adds 0. */
  savingsCents: number | null;
};

export function basketTotals(lines: readonly Pick<PricedLine, "lineCents" | "regularLineCents">[]): BasketTotals {
  let total = 0;
  let regular: number | null = 0;
  let saving = 0;
  for (const l of lines) {
    total += l.lineCents;
    regular = regular === null || l.regularLineCents === null ? null : regular + l.regularLineCents;
    saving += savingCents(l.lineCents, l.regularLineCents) ?? 0;
  }
  return { totalCents: total, regularTotalCents: regular, savingsCents: regular === null ? null : saving };
}

/** Savings of one offer per pack (savingCents), null without a verified regular price above the price. */
export function savingsCents(offer: Pick<Offer, "priceCents" | "regularPriceCents">): number | null {
  return savingCents(offer.priceCents, offer.regularPriceCents);
}
