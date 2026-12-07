/**
 * Identity + id resolution gates on the LIVE dataset (CONTRACTS §2, S7 P3):
 *  - every published product id and offer id resolves (1,669 + 1,669), unknown ids are reported, never dropped;
 *  - identityKey has no page / catalog suffix and equals identityKeyOf(product); brands are canonical;
 *  - matching is conservative (exact / probable / none) and id minting is deterministic and collision-free;
 *  - the repository's offer windows equal resolveWindow (CONTRACTS §1) for every offer.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { data, historical } from "@/lib/catalog";
import {
  canonicalBrand,
  familyKeyOf,
  identityKeyOf,
  matchConfidence,
  mintProductId,
  mintProductIds,
  type IdentityInput,
} from "@/lib/catalog/identity";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { createIdResolver, ID_ALIASES, resolveProductId, resolveSavedIds, validateAliases } from "@/lib/catalog/resolve";
import { resolveWindow } from "@/lib/offerPhase";
import { normaliseText } from "../../scripts/catalog/normalize-identity";

const allProducts = [...data.products, ...historical.products];
const allOffers = [...data.offers, ...historical.offers];
const byId = new Map(allProducts.map((p) => [p.id, p]));
const input = (id: string): IdentityInput => {
  const p = byId.get(id)!;
  return { brand: p.brand ?? null, name: p.name, descriptor: p.descriptor ?? null, packSize: p.packSize };
};

describe("id resolution (all published ids)", () => {
  it("resolves all 1,669 product ids to themselves", () => {
    expect(allProducts.length).toBe(1669);
    const bad = allProducts.filter((p) => resolveProductId(p.id) !== p.id).map((p) => p.id);
    expect(bad).toEqual([]);
  });

  it("resolves all 1,669 offer ids through the offer table (not by prefix)", () => {
    expect(allOffers.length).toBe(1669);
    const bad = allOffers.filter((o) => resolveProductId(o.id) !== o.productId).map((o) => o.id);
    expect(bad).toEqual([]);
    expect(resolveProductId("offer-nutella-1kg-4126")).toBe("nutella-1kg");
  });

  it("reports unknown ids instead of dropping them", () => {
    expect(resolveProductId("ne-obstaja-123")).toBeNull();
    expect(resolveProductId("")).toBeNull();
    const r = resolveSavedIds(["nutella-1kg", "ne-obstaja-123", "offer-nutella-1kg-4126", "nutella-1kg"]);
    expect(r.unknown).toEqual(["ne-obstaja-123"]);
    expect(r.resolved.map((x) => [x.id, x.productId, x.via])).toEqual([
      ["nutella-1kg", "nutella-1kg", "product"],
      ["offer-nutella-1kg-4126", "nutella-1kg", "offer"],
    ]);
  });

  it("follows alias chains, survives cycles and validates the alias table", () => {
    const r = createIdResolver({
      productIds: ["a", "b"],
      offers: [{ id: "offer-a", productId: "a" }],
      aliases: { old1: "old2", old2: "offer-a", loop1: "loop2", loop2: "loop1", gone: "nowhere" },
    });
    expect(r.resolveProductId("old1")).toBe("a");
    expect(r.resolveProductId("loop1")).toBeNull();
    expect(r.resolveProductId("gone")).toBeNull();
    expect(r.offerIdsFor("old1")).toEqual(["offer-a"]);
    const problems = validateAliases({ a: "b", x: "x", l1: "l2", l2: "l1", g: "nowhere", ok: "offer-a" }, new Set(["a", "b"]), new Set(["offer-a"]));
    expect(problems).toEqual([
      { alias: "a", problem: "shadows_live_id" },
      { alias: "x", problem: "self" },
      { alias: "l1", problem: "cycle" },
      { alias: "l2", problem: "cycle" },
      { alias: "g", problem: "dangling_target" },
    ]);
  });

  it("has a valid committed alias table", () => {
    const products = new Set(allProducts.map((p) => p.id));
    const offers = new Set(allOffers.map((o) => o.id));
    expect(validateAliases(ID_ALIASES, products, offers)).toEqual([]);
    for (const id of offers) expect(products.has(id)).toBe(false);
  });
});

describe("identity keys (live data)", () => {
  it("equal identityKeyOf(product) and carry no page or catalog suffix", () => {
    const bad = allProducts.filter((p) => p.identityKey !== identityKeyOf(input(p.id)) || /-p\d+(-|$)|-(4\d26|spec2026)$/.test(p.identityKey));
    expect(bad.map((p) => p.id)).toEqual([]);
  });

  it("use canonical brands", () => {
    expect(allProducts.filter((p) => (p.brand ?? null) !== canonicalBrand(p.brand)).map((p) => p.id)).toEqual([]);
  });

  it("are what normalize-identity produces (idempotent, nothing pending)", () => {
    for (const f of ["catalog.json", "historical.json"]) {
      const text = fs.readFileSync(path.join(process.cwd(), "src", "data", f), "utf8");
      expect(normaliseText(text).changes).toEqual([]);
    }
  });

  it("merge the same Prestige 319 g across catalogs (exact) but not the 166 g box (probable)", () => {
    expect(matchConfidence(input("ferrero-prestige-319g-p10-spec2026"), input("bonboniera-prestige-319g-4326"))).toBe("exact");
    expect(matchConfidence(input("prestige-166g-p18-4926"), input("bonboniera-prestige-319g-4326"))).toBe("probable");
    expect(byId.get("prestige-166g-p18-4926")!.name).toBe("Bonboniera Prestige");
  });

  it("keep Kras and Kraš apart, and Bajadera under Kraš on both 49/26 pages", () => {
    expect(canonicalBrand("Kras")).toBe("Kras");
    expect(identityKeyOf({ brand: "Kras", name: "X", descriptor: null, packSize: "1 kg" })).not.toBe(
      identityKeyOf({ brand: "Kraš", name: "X", descriptor: null, packSize: "1 kg" }),
    );
    expect(matchConfidence(input("bonboniera-bajadera-kras-300g-p18-4926"), input("bonboniera-bajadera-300g-p40-4926"))).toBe("exact");
  });

  it("normalise brand spelling and punctuation but not meaning", () => {
    expect(canonicalBrand("Head&Shoulders")).toBe("Head & Shoulders");
    expect(canonicalBrand("Nestle")).toBe("Nestlé");
    expect(canonicalBrand("SPAR to Go")).toBe("SPAR to go");
    expect(canonicalBrand("  ")).toBeNull();
    const a = { brand: "Milka", name: "Čokolada", descriptor: "lešnik", packSize: "100 g" };
    expect(matchConfidence(a, { ...a, packSize: "250 g" })).toBe("probable");
    expect(matchConfidence(a, { ...a, brand: null })).toBe("probable");
    expect(matchConfidence(a, { ...a, brand: "Gorenjka" })).toBe("none");
    expect(familyKeyOf(a)).toBe("milka--cokolada");
  });
});

describe("id minting", () => {
  it("is deterministic, readable and never collides with published ids", () => {
    const key = identityKeyOf({ brand: "Milka", name: "Čokolada", descriptor: null, packSize: "100 g" });
    expect(mintProductId("spar-5026", key)).toBe(mintProductId("spar-5026", key));
    expect(mintProductId("spar-5026", key)).toMatch(/^cokolada-100g-spar-5026-[0-9a-f]{6}$/);
    const taken = new Set(allProducts.map((p) => p.id));
    const recs = [
      { catalogId: "spar-5026", identityKey: key, page: 4, y: 0.5, x: 0.1 },
      { catalogId: "spar-5026", identityKey: key, page: 2, y: 0.1, x: 0.1 },
    ];
    const ids = mintProductIds(recs, taken);
    expect(ids[1]).toBe(mintProductId("spar-5026", key)); // earlier in reading order gets ordinal 1
    expect(ids[0]).toBe(mintProductId("spar-5026", key, 2));
    expect(mintProductIds([...recs].reverse(), taken)).toEqual([...ids].reverse());
    const live = allProducts.map((p) => ({ catalogId: "x", identityKey: p.identityKey, page: 1, y: 0, x: 0 }));
    const minted = mintProductIds(live, taken);
    expect(new Set(minted).size).toBe(minted.length);
    expect(minted.filter((id) => taken.has(id))).toEqual([]);
  });
});

describe("repository windows use the shared resolver (CONTRACTS §1)", () => {
  it("matches resolveWindow for every live and historical offer", () => {
    const repo = getCatalogRepository();
    const catalogs = new Map([...data.catalogs, ...historical.catalogs].map((c) => [c.id, c]));
    const placements = [...data.placements, ...historical.placements];
    for (const o of allOffers) {
      const c = catalogs.get(o.catalogId)!;
      const first = placements
        .filter((pl) => pl.offerId === o.id)
        .sort((a, b) => a.pdfPageIndex - b.pdfPageIndex || a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x)[0];
      const w = resolveWindow({ offer: o.validity, pdfPage: first?.pdfPageNumber ?? null, pageRules: c.pageRules, catalog: c });
      expect(repo.offerWindow(o.id), o.id).toEqual(w ? { from: w.from, to: w.to } : null);
    }
  });
});
