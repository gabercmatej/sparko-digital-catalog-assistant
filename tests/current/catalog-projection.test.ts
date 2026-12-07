/**
 * Card projection over the LIVE dataset (src/data): every live offer projects, carries no internal fields,
 * and the window it reports is the CONTRACTS §1 window. Also records the byte budget against full records.
 */
import { describe, expect, it } from "vitest";
import { data, getCatalog, getPlacements, getProduct, historical } from "@/lib/catalog";
import { resolveWindow } from "@/lib/offerPhase";
import { toProductCard, toProductCards } from "@/lib/catalog/projection";

const historicalIds = new Set(historical.catalogs.map((c) => c.id));
const lookup = {
  product: getProduct,
  catalog: getCatalog,
  placements: getPlacements,
  isHistorical: (id: string) => historicalIds.has(id),
};

describe("card projection (live data)", () => {
  const { cards, missing } = toProductCards(data.offers, lookup, { today: "2026-12-07" });

  it("projects every live offer", () => {
    expect(missing).toEqual([]);
    expect(cards).toHaveLength(data.offers.length);
  });

  it("never leaks internal fields", () => {
    const keys = new Set(cards.flatMap((c) => Object.keys(c)));
    for (const k of ["aliases", "verification", "sourceQuote", "identityKey", "categories", "provenance", "evidence"]) expect(keys.has(k)).toBe(false);
    expect(JSON.stringify(cards)).not.toMatch(/"provenance"|"verification"|"aliases"/);
  });

  it("uses the contract window and a page for every live offer", () => {
    for (const c of cards) {
      expect(c.validity).not.toBeNull();
      expect(c.page).not.toBeNull();
      expect(c.historical).toBe(false);
      expect(c.phase).toBeDefined();
      const o = data.offers.find((x) => x.id === c.offerId)!;
      const cat = getCatalog(o.catalogId)!;
      const w = resolveWindow({ offer: o.validity, pdfPage: c.page!.pdfPageNumber, pageRules: cat.pageRules, catalog: cat });
      expect(c.validity).toEqual(w);
    }
  });

  it("projects historical offers on demand", () => {
    const o = historical.offers[0];
    const card = toProductCard({ product: getProduct(o.productId)!, offer: o, catalog: getCatalog(o.catalogId)!, historical: true });
    expect(card.historical).toBe(true);
    expect(card.phase).toBeUndefined();
  });

  it("rejects a mismatched offer", () => {
    const [a, b] = data.offers;
    expect(() => toProductCard({ product: getProduct(b.productId)!, offer: a, catalog: getCatalog(a.catalogId)! })).toThrow();
  });

  it("is smaller than the full live product+offer+placement records", () => {
    const full = JSON.stringify({ products: data.products, offers: data.offers, placements: data.placements }).length;
    const slim = JSON.stringify(toProductCards(data.offers, lookup).cards).length;
    expect(slim).toBeLessThan(full);
  });
});
