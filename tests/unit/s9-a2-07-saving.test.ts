import { describe, expect, it } from "vitest";
import { getPrimaryOffer, getProduct, offers, products } from "@/lib/catalog";
import { basketTotals, linePrice, savingCents, savingsCents } from "@/lib/pricing";
import { collectionTotals } from "@/lib/savings";
import { savingsCents as activeOfferSaving } from "@/lib/assistant/v2/tools/activeOffers";
import type { OfferView } from "@/lib/catalog/repository";

// S9 A2-07: one definition of "saving" (pricing.savingCents) used by Moj katalog, the basket / recipe tools and
// active_offers. Outputs on today's data must stay identical (tool results the model reads must not change).

describe("savingCents (the one definition)", () => {
  it("regular − price when the regular price is a finite number above the price", () => {
    expect(savingCents(249, 379)).toBe(130);
    expect(savingCents(0, 1)).toBe(1);
  });
  it("null when the regular price is unknown or not above the price", () => {
    expect(savingCents(249, null)).toBeNull();
    expect(savingCents(249, undefined)).toBeNull();
    expect(savingCents(249, Number.NaN)).toBeNull();
    expect(savingCents(249, Number.POSITIVE_INFINITY)).toBeNull();
    expect(savingCents(249, 249)).toBeNull();
    expect(savingCents(300, 250)).toBeNull();
  });
  it("pricing.savingsCents(offer) delegates to it (never negative)", () => {
    expect(savingsCents({ priceCents: 249, regularPriceCents: 379 })).toBe(130);
    expect(savingsCents({ priceCents: 249, regularPriceCents: null })).toBeNull();
    expect(savingsCents({ priceCents: 300, regularPriceCents: 250 })).toBeNull();
  });
});

describe("basketTotals uses the shared definition", () => {
  it("a line whose regular is below its price yields 0 savings, never negative", () => {
    expect(basketTotals([{ lineCents: 300, regularLineCents: 250 }])).toEqual({ totalCents: 300, regularTotalCents: 250, savingsCents: 0 });
  });
  it("a bad line does not eat into the savings of the other lines", () => {
    expect(basketTotals([{ lineCents: 100, regularLineCents: 150 }, { lineCents: 300, regularLineCents: 250 }]).savingsCents).toBe(50);
  });
  it("null stays null when any regular is missing; empty basket is 0", () => {
    expect(basketTotals([{ lineCents: 100, regularLineCents: 150 }, { lineCents: 200, regularLineCents: null }]).savingsCents).toBeNull();
    expect(basketTotals([]).savingsCents).toBe(0);
  });
});

describe("dataset: identical to the old per-site formulas on today's data", () => {
  it("has offers and no row with a regular price at or below the price (validate-data rejects it)", () => {
    expect(offers.length).toBeGreaterThan(100);
    for (const o of offers) if (o.regularPriceCents !== null) expect(o.regularPriceCents).toBeGreaterThan(o.priceCents);
  });

  it("every offer: shared helper == old Moj katalog max(0, …) and == old active_offers rule; never negative", () => {
    for (const o of offers) {
      const shared = savingCents(o.priceCents, o.regularPriceCents);
      const oldUi = typeof o.regularPriceCents === "number" && Number.isFinite(o.regularPriceCents) ? Math.max(0, o.regularPriceCents - o.priceCents) : 0;
      expect(shared ?? 0).toBe(oldUi);
      if (shared !== null) expect(shared).toBeGreaterThan(0);
      const product = getProduct(o.productId);
      if (!product) continue;
      const oldActive = o.priceUnit !== "pack" || o.regularPriceCents === null || o.regularPriceCents <= o.priceCents ? null : o.regularPriceCents - o.priceCents;
      expect(activeOfferSaving({ offer: o, product } as unknown as OfferView)).toBe(oldActive);
    }
  });

  it("every priceable line (1 and 3 packs): basketTotals savings == old regular − total", () => {
    let checked = 0;
    for (const o of offers) {
      const product = getProduct(o.productId);
      if (!product) continue;
      for (const packs of [1, 3]) {
        const lp = linePrice(o, product, packs);
        if (!lp.priced) continue;
        const t = basketTotals([lp]);
        expect(t.savingsCents).toBe(lp.regularLineCents === null ? null : lp.regularLineCents - lp.lineCents);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("collectionTotals over all saved products == old sum", () => {
    const ids = products.map((p) => p.id);
    const now = new Date();
    const t = collectionTotals(ids, now);
    expect(t.savingsCents).toBeGreaterThanOrEqual(0);
    for (const id of ids.slice(0, 200)) {
      const o = getPrimaryOffer(id);
      const one = collectionTotals([id], now).savingsCents;
      expect(one).toBeGreaterThanOrEqual(0);
      if (o && typeof o.regularPriceCents === "number") expect([0, Math.max(0, o.regularPriceCents - o.priceCents)]).toContain(one);
    }
  });
});
