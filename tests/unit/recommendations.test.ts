import { describe, expect, it } from "vitest";
import { getPrimaryOffer, getProduct, products, recipes } from "@/lib/catalog";
import {
  DEFAULT_RECOMMENDATION_LIMIT,
  EDITORIAL_REASON,
  MAX_PER_PRIMARY_CATEGORY,
  RECOMMENDATION_WEIGHTS,
  explainSignals,
  getRecommendations,
  signalReason,
  type Recommendation,
} from "@/lib/recommendations";

const allIds = products.map((p) => p.id);
// Two products of the same named line in the current data (derived, so the test survives data swaps).
const LINE_PAIR = (() => {
  const byLine = new Map<string, string[]>();
  for (const p of products) if (p.line) byLine.set(p.line, [...(byLine.get(p.line) ?? []), p.id]);
  const [line, ids] = [...byLine.entries()].find(([l, ids]) => l === "S-BUDGET" && ids.length >= 2) ?? [...byLine.entries()].find(([, ids]) => ids.length >= 2)!;
  return { line, saved: ids[0], other: ids[1] };
})();

/** Every saved-set we probe: each single product, and a few pairs. */
const probes: string[][] = [...allIds.map((id) => [id]), allIds.slice(0, 2), allIds.slice(1, 3), allIds.slice(-2)];

function primaryCat(id: string) {
  return getProduct(id)!.categories[0];
}

function checkDiversity(recs: Recommendation[]) {
  const counts = new Map<string, number>();
  for (const r of recs) counts.set(primaryCat(r.productId), (counts.get(primaryCat(r.productId)) ?? 0) + 1);
  return counts;
}

describe("getRecommendations", () => {
  it("never recommends saved or excluded products", () => {
    for (const saved of probes) {
      const recs = getRecommendations(saved);
      for (const r of recs) expect(saved).not.toContain(r.productId);
    }
    const excluded = allIds.slice(0, 1);
    for (const r of getRecommendations([allIds[allIds.length - 1]], { excludeIds: excluded })) {
      expect(excluded).not.toContain(r.productId);
    }
  }, 30_000); // loops over every current product (probes)

  it("returns valid product/offer pairs with positive scores equal to the signal weights", () => {
    for (const saved of probes) {
      for (const r of getRecommendations(saved)) {
        expect(getProduct(r.productId)).toBeDefined();
        expect(getPrimaryOffer(r.productId)?.id).toBe(r.offerId);
        expect(r.editorial).toBe(false);
        expect(r.score).toBeGreaterThan(0);
        expect(r.score).toBe(r.signals.reduce((s, x) => s + x.weight, 0));
        for (const s of r.signals) expect(saved).toContain(s.viaProductId);
      }
    }
  }, 30_000); // loops over every current product (probes)

  it("derives the visible reason from the strongest real signal", () => {
    for (const saved of probes) {
      for (const r of getRecommendations(saved)) {
        expect(r.signals.length).toBeGreaterThan(0);
        expect(r.reason).toBe(signalReason(r.signals[0]));
        expect(r.reason).toBe(explainSignals(r.signals)[0]);
        const cand = getProduct(r.productId)!;
        for (const s of r.signals) {
          if (s.kind === "line") {
            expect(cand.line).toBe(s.detail);
            expect(getProduct(s.viaProductId)!.line).toBe(s.detail);
          }
          if (s.kind === "brand") expect(cand.brand).toBe(s.detail);
          if (s.kind === "recipe") {
            const recipe = recipes.find((x) => x.id === s.detail)!;
            expect(recipe).toBeDefined();
          }
          if (s.kind === "category") expect(cand.categories).toContain(s.detail);
          if (s.kind === "theme") expect(cand.theme).toBe(s.detail);
        }
      }
    }
  });

  it("uses the line reason for two products of the same line (S-BUDGET)", () => {
    // Use the full ranked list: the sibling may fall outside the top 6.
    expect(LINE_PAIR.line).toBe("S-BUDGET");
    const recs = getRecommendations([LINE_PAIR.saved], { limit: 1000 });
    const sibling = recs.find((r) => r.productId === LINE_PAIR.other);
    expect(sibling).toBeDefined();
    expect(sibling!.reason).toBe(`Tudi iz linije ${LINE_PAIR.line}`);
    expect(sibling!.signals[0].kind).toBe("line");
  });

  it("lets a +3 line match dominate over category-only matches", () => {
    for (const saved of probes) {
      const all = getRecommendations(saved, { limit: 1000 });
      const lineRecs = all.filter((r) => r.signals.some((s) => s.kind === "line" || s.kind === "brand"));
      const catOnly = all.filter((r) => r.signals.length === 1 && r.signals[0].kind === "category");
      for (const l of lineRecs) {
        expect(l.score).toBeGreaterThanOrEqual(RECOMMENDATION_WEIGHTS.line);
        expect(["line", "brand"]).toContain(l.signals[0].kind);
        for (const c of catOnly) {
          expect(l.score).toBeGreaterThan(c.score);
          // Same primary category -> diversification cannot reorder them: line first.
          if (primaryCat(l.productId) === primaryCat(c.productId)) {
            expect(all.indexOf(l)).toBeLessThan(all.indexOf(c));
          }
        }
      }
    }
  }, 30_000); // pairwise check over ~500 current products

  it("is deterministic", () => {
    for (const saved of probes) {
      expect(getRecommendations(saved)).toEqual(getRecommendations(saved));
      expect(getRecommendations([...saved].reverse())).toEqual(getRecommendations(saved));
    }
  }, 30_000); // loops over every current product (probes)

  it("returns at most 6 results by default and honours limit", () => {
    for (const saved of [...probes, []]) {
      expect(getRecommendations(saved).length).toBeLessThanOrEqual(DEFAULT_RECOMMENDATION_LIMIT);
      expect(getRecommendations(saved, { limit: 2 }).length).toBeLessThanOrEqual(2);
    }
  }, 30_000); // loops over every current product (probes)

  it("diversifies: at most two per primary category unless filling is unavoidable", () => {
    for (const saved of [...probes, []]) {
      const recs = getRecommendations(saved);
      const counts = checkDiversity(recs);
      const over = [...counts.values()].some((n) => n > MAX_PER_PRIMARY_CATEGORY);
      if (over) {
        // Over the cap only when no other eligible category was available to fill the slots.
        const all = getRecommendations(saved, { limit: 1000 });
        const distinct = new Set(all.map((r) => primaryCat(r.productId)));
        expect(distinct.size * MAX_PER_PRIMARY_CATEGORY).toBeLessThan(Math.min(DEFAULT_RECOMMENDATION_LIMIT, all.length) + 1);
      }
    }
  }, 30_000); // loops over every current product (probes)

  it("returns editorial picks when nothing is saved, never presented as personalised", () => {
    const recs = getRecommendations([]);
    expect(recs.length).toBe(Math.min(DEFAULT_RECOMMENDATION_LIMIT, products.filter((p) => getPrimaryOffer(p.id)).length));
    for (const r of recs) {
      expect(r.editorial).toBe(true);
      expect(r.reason).toBe(EDITORIAL_REASON);
      expect(r.signals).toEqual([]);
    }
    // Lowest editorial rank comes first.
    expect(recs[0].productId).toBe(products[0].id);
    // Unknown saved IDs are treated as nothing saved.
    expect(getRecommendations(["does-not-exist"])).toEqual(recs);
  });

  it("fillEditorial tops up with flagged editorial picks only", () => {
    const recs = getRecommendations([LINE_PAIR.saved], { fillEditorial: true });
    expect(new Set(recs.map((r) => r.productId)).size).toBe(recs.length);
    for (const r of recs) {
      expect(r.productId).not.toBe(LINE_PAIR.saved);
      if (r.editorial) expect(r.reason).toBe(EDITORIAL_REASON);
    }
  });

  it("is pure: does not mutate its inputs or the catalog", () => {
    const saved = Object.freeze([LINE_PAIR.saved]) as unknown as string[];
    const exclude = Object.freeze([LINE_PAIR.other]) as unknown as string[];
    const before = JSON.stringify(products);
    getRecommendations(saved, { excludeIds: exclude });
    getRecommendations([]);
    expect(JSON.stringify(products)).toBe(before);
    expect(saved).toEqual([LINE_PAIR.saved]);
  });

  describe("expanded list (explicit limit above the default)", () => {
    const opts = { limit: 18, fillEditorial: true };
    const sets: string[][] = [[], [allIds[0]], [allIds[0], allIds[40], allIds[90]]];

    it("produces at least 12 items, none saved, without duplicate ids or articles", () => {
      for (const saved of sets) {
        const recs = getRecommendations(saved, opts);
        expect(recs.length).toBeGreaterThanOrEqual(12);
        expect(recs.length).toBeLessThanOrEqual(18);
        const ids = recs.map((r) => r.productId);
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) expect(saved).not.toContain(id);
        const keys = recs.map((r) => {
          const p = getProduct(r.productId)!;
          return [p.brand, p.name, p.packSize].join("|").toLowerCase();
        });
        expect(new Set(keys).size).toBe(keys.length);
      }
    });

    it("is deterministic and independent of saved order", () => {
      const a = getRecommendations(sets[1], opts);
      expect(getRecommendations(sets[1], opts)).toEqual(a);
      expect(getRecommendations([...sets[2]].reverse(), opts)).toEqual(getRecommendations(sets[2], opts));
    });

    it("keeps the default limit and cap unchanged", () => {
      for (const saved of sets) {
        const recs = getRecommendations(saved, { fillEditorial: true });
        expect(recs.length).toBeLessThanOrEqual(DEFAULT_RECOMMENDATION_LIMIT);
        for (const n of checkDiversity(recs).values()) expect(n).toBeLessThanOrEqual(MAX_PER_PRIMARY_CATEGORY);
      }
    });
  });
});
