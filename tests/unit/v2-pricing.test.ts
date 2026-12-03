import { describe, expect, it } from "vitest";
import { basketTotals, derivedUnitPrice, formatEur, linePrice, packPrice, productContent, savingsCents, unitPrice } from "@/lib/pricing";
import type { Offer, Product } from "@/lib/types";

type PriceOffer = Pick<Offer, "priceCents" | "priceUnit" | "regularPriceCents" | "unitPrice">;
const offer = (over: Partial<PriceOffer> = {}): PriceOffer => ({ priceCents: 199, priceUnit: "pack", regularPriceCents: 249, unitPrice: null, ...over });
const qty = (amount: number, unit: "g" | "kg" | "ml" | "l" | "kos"): Pick<Product, "quantity"> => ({ quantity: { amount, unit } });
const NONE: Pick<Product, "quantity"> = { quantity: null };

describe("V2 pricing: formatEur", () => {
  it("formats integer cents in Slovenian notation", () => {
    expect(formatEur(199)).toBe("1,99 €");
    expect(formatEur(5)).toBe("0,05 €");
    expect(formatEur(0)).toBe("0,00 €");
    expect(formatEur(123456)).toBe("1.234,56 €");
    expect(formatEur(-50)).toBe("-0,50 €");
  });
  it("refuses non-integer cents", () => {
    expect(() => formatEur(1.5)).toThrow(RangeError);
  });
});

describe("V2 pricing: unit price per kg / l", () => {
  it("computes from pack content", () => {
    expect(unitPrice(offer({ priceCents: 119 }), qty(1, "l"))).toEqual({ cents: 119, per: "l", basis: "computed" });
    expect(unitPrice(offer({ priceCents: 359 }), qty(500, "g"))).toEqual({ cents: 718, per: "kg", basis: "computed" });
    expect(unitPrice(offer({ priceCents: 99 }), qty(330, "ml"))).toEqual({ cents: 300, per: "l", basis: "computed" });
    expect(unitPrice(offer({ priceCents: 100 }), qty(3, "g"))).toEqual({ cents: 33333, per: "kg", basis: "computed" });
  });
  it("uses printed unit price and per-kg offers as printed; 100 g → kg; pieces → null", () => {
    expect(unitPrice(offer({ unitPrice: { cents: 812, per: "kg" } }), qty(500, "g"))).toEqual({ cents: 812, per: "kg", basis: "printed" });
    expect(unitPrice(offer({ priceUnit: "kg", priceCents: 899 }), NONE)).toEqual({ cents: 899, per: "kg", basis: "printed" });
    expect(unitPrice(offer({ priceUnit: "100g", priceCents: 129 }), NONE)).toEqual({ cents: 1290, per: "kg", basis: "computed" });
    expect(unitPrice(offer({ priceUnit: "kos" }), qty(1, "kg"))).toBeNull();
    expect(unitPrice(offer(), qty(6, "kos"))).toBeNull();
    expect(unitPrice(offer(), NONE)).toBeNull();
  });
  it("productContent normalizes to g / ml", () => {
    expect(productContent(qty(1.5, "l"))).toEqual({ amount: 1500, dim: "volume" });
    expect(productContent(qty(0, "g"))).toBeNull();
  });
});

describe("V2 pricing: lines and baskets", () => {
  it("line total = pack price × packs, regular line likewise", () => {
    expect(linePrice(offer(), NONE, 3)).toEqual({ priced: true, packs: 3, unitCents: 199, lineCents: 597, regularLineCents: 747, basis: "printed" });
  });
  it("regular line is null without regular price", () => {
    const lp = linePrice(offer({ regularPriceCents: null }), NONE, 2);
    expect(lp).toMatchObject({ priced: true, lineCents: 398, regularLineCents: null });
  });
  it("weight-priced offers need a known mass; invalid packs are refused", () => {
    expect(packPrice(offer({ priceUnit: "kg", priceCents: 899 }), qty(500, "g"))).toEqual({ cents: 450, basis: "computed" });
    expect(packPrice(offer({ priceUnit: "100g", priceCents: 129 }), qty(250, "g"))).toEqual({ cents: 323, basis: "computed" });
    expect(linePrice(offer({ priceUnit: "kg" }), NONE, 1)).toEqual({ priced: false, packs: 1, reason: "weight_priced_unknown_weight" });
    expect(linePrice(offer({ priceUnit: "kg" }), qty(1, "l"), 1)).toMatchObject({ priced: false, reason: "weight_priced_unknown_weight" });
    expect(linePrice(offer(), NONE, 0)).toMatchObject({ priced: false, reason: "invalid_packs" });
    expect(linePrice(offer(), NONE, 1.5)).toMatchObject({ priced: false, reason: "invalid_packs" });
  });
  it("basket total, regular total and savings", () => {
    const a = linePrice(offer({ priceCents: 249, regularPriceCents: 379 }), NONE, 2);
    const b = linePrice(offer({ priceCents: 119, regularPriceCents: 139 }), NONE, 1);
    if (!a.priced || !b.priced) throw new Error("expected priced");
    expect(basketTotals([a, b])).toEqual({ totalCents: 617, regularTotalCents: 897, savingsCents: 280 });
  });
  it("basket regular total and savings are null when any regular price is missing (never partially summed)", () => {
    expect(basketTotals([{ lineCents: 100, regularLineCents: 150 }, { lineCents: 200, regularLineCents: null }])).toEqual({ totalCents: 300, regularTotalCents: null, savingsCents: null });
    expect(basketTotals([])).toEqual({ totalCents: 0, regularTotalCents: 0, savingsCents: 0 });
  });
  it("offer savings: null without regular price", () => {
    expect(savingsCents({ priceCents: 249, regularPriceCents: 379 })).toBe(130);
    expect(savingsCents({ priceCents: 249, regularPriceCents: null })).toBeNull();
  });
  it("all results are integer cents", () => {
    const lp = linePrice(offer({ priceUnit: "100g", priceCents: 133, regularPriceCents: 177 }), qty(333, "g"), 7);
    if (!lp.priced) throw new Error("expected priced");
    for (const v of [lp.unitCents, lp.lineCents, lp.regularLineCents!]) expect(Number.isInteger(v)).toBe(true);
  });
});

describe("V2 pricing: derivedUnitPrice", () => {
  const pack = (unit: "g" | "ml" | "kos", total: number, over: { approx?: boolean; range?: unknown } = {}) => ({ unit, total, approx: false, range: null, ...over });
  it("per piece from an exact piece count; per kg / l from exact content when the record has no quantity", () => {
    expect(derivedUnitPrice(offer({ priceCents: 499 }), NONE, pack("kos", 18))).toEqual({ cents: 28, per: "kos", basis: "derived", count: 18 });
    expect(derivedUnitPrice(offer({ priceCents: 250 }), NONE, pack("g", 500))).toEqual({ cents: 500, per: "kg", basis: "derived", count: 1 });
    expect(derivedUnitPrice(offer({ priceCents: 120, priceUnit: "kos" }), NONE, null)).toEqual({ cents: 120, per: "kos", basis: "derived", count: 1 });
  });
  it("never derives from a range, an approximate or unknown pack, nor when a unit price exists", () => {
    expect(derivedUnitPrice(offer(), NONE, pack("g", 275, { range: [275, 300], approx: true }))).toBeNull();
    expect(derivedUnitPrice(offer(), NONE, pack("kos", 10, { approx: true }))).toBeNull();
    expect(derivedUnitPrice(offer(), NONE, null)).toBeNull();
    expect(derivedUnitPrice(offer(), qty(1, "l"), pack("ml", 1000))).toBeNull();
  });
});
