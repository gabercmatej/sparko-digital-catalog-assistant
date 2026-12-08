/** S7 final (Lead 2): catalog lifecycle states and genuine saved-product re-resolution (pure; no dataset writes). */
import { describe, expect, it } from "vitest";
import { catalogLifecycles, isGenuineMatch, reresolveSaved, seriesOf, type LifecycleCatalog, type ProductIdentity } from "@/lib/catalogLifecycle";
import { catalogs, products } from "@/lib/catalog";
import { CATALOG_RETENTION } from "@/config/catalogRetention";

const cat = (id: string, validFrom: string, validTo: string, extra: Partial<LifecycleCatalog> = {}): LifecycleCatalog => ({ id, validFrom, validTo, ...extra });
const state = (all: LifecycleCatalog[], today: string, opts = {}) => Object.fromEntries(catalogLifecycles(all, today, opts).map((l) => [l.id, l]));

describe("catalog lifecycle", () => {
  const all = [
    cat("spar-4826", "2026-11-25", "2026-12-08"),
    cat("spar-4926", "2026-12-02", "2026-12-15"),
    cat("spar-5026", "2026-12-09", "2026-12-22"),
    cat("interspar-1426", "2026-10-07", "2026-10-20"),
    cat("despar-koper-1926", "2026-12-02", "2026-12-15", { availability: "Samo v trgovini DESPAR Koper." }),
    cat("specialitete-2026", "2026-12-02", "2026-12-31", { pageRules: [{ pdfPages: [12, 13], from: "2026-12-02", to: "2027-01-06" }] }),
    cat("old-hist-0126", "2026-12-01", "2026-12-31", { historical: true }),
  ];
  const s = state(all, "2026-12-08", { retained: ["spar-4826", "spar-4926"] });

  it("series strips only the trailing issue number", () => {
    expect(seriesOf("spar-4926")).toBe("spar");
    expect(seriesOf("despar-koper-1926")).toBe("despar-koper");
    expect(seriesOf("specialitete-2026")).toBe("specialitete");
  });

  it("upcoming, active, superseded, expired (retained), archived", () => {
    expect(s["spar-5026"].state).toBe("upcoming");
    expect(s["spar-4926"].state).toBe("active");
    expect(s["spar-4826"].state).toBe("superseded");
    expect(s["spar-4826"].supersededBy).toBe("spar-4926");
    expect(s["interspar-1426"].state).toBe("archived");
    expect(s["old-hist-0126"].state).toBe("archived");
    const later = state(all, "2026-12-10", { retained: ["spar-4826"] });
    expect(later["spar-4826"].state).toBe("expired");
    expect(later["spar-4926"].state).toBe("superseded");
    expect(later["spar-4926"].supersededBy).toBe("spar-5026");
  });

  it("a store-specific edition is not superseded by the general series and reports its scope", () => {
    expect(s["despar-koper-1926"].state).toBe("active");
    expect(s["despar-koper-1926"].storeScope).toBe("Samo v trgovini DESPAR Koper.");
    expect(s["spar-4926"].storeScope).toBeNull();
  });

  it("page-specific validity exceptions extend the last printed day and are listed", () => {
    const sp = state(all, "2027-01-03")["specialitete-2026"];
    expect(sp.state).toBe("active");
    expect(sp.lastDay).toBe("2027-01-06");
    expect(sp.pageExceptions).toEqual([{ pdfPages: [12, 13], from: "2026-12-02", to: "2027-01-06" }]);
    expect(state(all, "2027-01-07")["specialitete-2026"].state).toBe("archived");
  });

  it("an explicit corrected re-issue supersedes the edition it replaces; printed dates are untouched", () => {
    const withFix = [...all, cat("spar-4926-fix", "2026-12-02", "2026-12-15")];
    const r = state(withFix, "2026-12-08", { reissues: { "spar-4926-fix": "spar-4926" } });
    expect(r["spar-4926"].state).toBe("superseded");
    expect(r["spar-4926"].supersededBy).toBe("spar-4926-fix");
    expect(r["spar-4926"].firstDay).toBe("2026-12-02");
    expect(r["spar-4926"].lastDay).toBe("2026-12-15");
  });

  it("rejects an impossible today", () => {
    expect(() => catalogLifecycles(all, "2026-02-30")).toThrow(RangeError);
  });

  it("classifies the production catalogs without throwing, retained ids from the pilot policy", () => {
    const l = catalogLifecycles(catalogs, "2026-12-08", { retained: CATALOG_RETENTION.retainedCatalogIds });
    expect(l).toHaveLength(catalogs.length);
    for (const id of CATALOG_RETENTION.retainedCatalogIds) expect(l.find((x) => x.id === id)?.retained).toBe(true);
  });
});

describe("genuine re-resolution of saved products", () => {
  const base: ProductIdentity = { identityKey: "k", brand: "Milka", descriptor: "mlečna, lešnik", quantity: { amount: 100, unit: "g" } };

  it("matches the same article, ignoring punctuation, case and 0.1 kg = 100 g", () => {
    expect(isGenuineMatch(base, { ...base, descriptor: "Mlečna lešnik" })).toBe(true);
    expect(isGenuineMatch(base, { ...base, quantity: { amount: 0.1, unit: "kg" } })).toBe(true);
    expect(isGenuineMatch(base, { ...base, quantity: null })).toBe(true);
  });

  it("never substitutes another size, variant or brand", () => {
    expect(isGenuineMatch(base, { ...base, quantity: { amount: 250, unit: "g" } })).toBe(false);
    expect(isGenuineMatch(base, { ...base, descriptor: "mlečna, jagoda" })).toBe(false);
    expect(isGenuineMatch(base, { ...base, brand: "Spar" })).toBe(false);
    expect(isGenuineMatch(base, { ...base, identityKey: "other" })).toBe(false);
  });

  it("the saved record survives; a match must be priceable", () => {
    const saved = { ...base, id: "a" };
    const same = { ...base, id: "b" };
    const bigger = { ...base, id: "c", quantity: { amount: 250, unit: "g" } };
    expect(reresolveSaved(saved, [bigger, same], () => true)).toEqual({ saved, match: same });
    expect(reresolveSaved(saved, [same], () => false)).toEqual({ saved, match: null });
  });

  it("production identity groups stay matched (no regression in currentEquivalent)", () => {
    const groups = new Map<string, typeof products>();
    for (const p of products) groups.set(p.identityKey, [...(groups.get(p.identityKey) ?? []), p]);
    let pairs = 0;
    let broken = 0;
    for (const g of groups.values())
      for (const a of g)
        for (const b of g)
          if (a.id !== b.id) {
            pairs++;
            if (!isGenuineMatch(a, b)) broken++;
          }
    expect(pairs).toBeGreaterThan(0);
    expect(broken).toBe(0);
  });
});
