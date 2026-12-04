import { describe, expect, it } from "vitest";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { perPerson } from "@/lib/assistant/v2/tools/common";
import { carriesBrand } from "@/lib/assistant/v2/tools/searchProducts";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { brandLexicon, parseQuery } from "@/lib/search/parser";
import { vocabulary } from "@/lib/search/suggest";

// Sprint 5 round 2: brand typos (P5), brand_unmatched (P6), per-piece compare (P7), per_person (P8), idempotent
// zod parses (P4). Every number below is computed by a tool from catalog data; the model only quotes it.
const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const T = (n: string) => {
  const t = tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const ctx = (asOf: string) => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] as string[] });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const search = async (query: string, asOf = "2026-10-30"): Promise<Any> => T("search_products").run({ query } as Any, ctx(asOf));

describe("P5 brand typo tolerance (index vocabulary only)", () => {
  it("'nescafee clasic' finds Nescafé Classic first", async () => {
    const r = await search("nescafee clasic");
    expect(r.ok).toBe(true);
    expect(r.data.brand).toBe("nescafe");
    expect(r.data.results[0].product_id).toBe("nescafe-classic-instant-kava-200g-4426");
    expect(r.data.results[0].offer.price_cents).toBe(699);
    expect(r.data.did_you_mean).toContain("nescafe");
  });

  it("a real brand is never fuzzed into another brand; dictionary words are not brands", async () => {
    const products = await repo.listProducts();
    const brands = brandLexicon(products);
    const opts = { brands, vocabulary: vocabulary(products) };
    expect(parseQuery("milka", opts).brand).toBe("milka");
    // "pivko" is a small beer (diminutive of pivo), not the brand Pivka.
    expect(parseQuery("pivko", opts).brand).toBeNull();
    // Every single-word brand parses to itself, uncorrected.
    for (const b of brands.filter((x) => /^[a-z]+$/.test(x))) {
      const q = parseQuery(b, opts);
      expect(q.brand, b).toBe(b);
      for (const t of q.terms) if (t.kind === "word") expect(t.correction ?? null, b).toBeNull();
    }
  });

  it("no correction when two brands are one edit away", () => {
    const q = parseQuery("dorto", { brands: ["dorta", "dortx"] });
    expect(q.brand).toBeNull();
    const one = parseQuery("dorto", { brands: ["dorta"] });
    expect(one.brand).toBe("dorta");
  });

  it("a word printed in the catalog is never read as a misspelt brand", () => {
    const q = parseQuery("dorto", { brands: ["dorta"], vocabulary: new Set(["dorto"]) });
    expect(q.brand).toBeNull();
  });
});

describe("P6 brand / brand_unmatched", () => {
  it("Persil is named but no kept row carries it", async () => {
    const r = await search("pralni prašek Persil");
    expect(r.ok).toBe(true);
    expect(r.data.brand).toBe("persil");
    expect(r.data.brand_unmatched).toBe(true);
    for (const row of r.data.results) expect(`${row.brand ?? ""} ${row.name}`.toLowerCase()).not.toContain("persil");
  });

  it("a matched brand is not flagged; no brand = null / false", async () => {
    const r = await search("nescafe classic");
    expect(r.data.brand).toBe("nescafe");
    expect(r.data.brand_unmatched).toBe(false);
    const plain = await search("mleko");
    expect(plain.data.brand).toBeNull();
    expect(plain.data.brand_unmatched).toBe(false);
  });

  it("carriesBrand matches whole words of brand, line or name", () => {
    expect(carriesBrand({ brand: "Nescafé", line: null, name: "Instant kava Classic" }, "nescafe")).toBe(true);
    expect(carriesBrand({ brand: "Ariel", line: null, name: "Pralni prašek" }, "persil")).toBe(false);
    expect(carriesBrand({ brand: null, line: null, name: "Milkana sir" }, "milka")).toBe(false);
  });
});

describe("P7 compare_products per-piece unit price", () => {
  const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426";
  const VIOLETA = "violeta-toaletni-papir-strong-soft-mega0826";
  it("rows carry the derived price per piece, consistent with search", async () => {
    const c: Any = await T("compare_products").run({ product_ids: [PALOMA, VIOLETA] } as Any, ctx("2026-12-04"));
    expect(c.ok).toBe(true);
    const [p, v] = c.data.products;
    expect(p.unit_price).toEqual({ cents: 47, per: "kos", basis: "derived", count: 10 });
    expect(v.unit_price).toEqual({ cents: 27, per: "kos", basis: "derived", count: 20 });
    expect(p.unit_price.cents).toBe(p.offer.derived_unit_price.cents);
    expect(c.data.cheapest_by_piece).toMatchObject({ product_id: VIOLETA, cents: 27, per: "kos", count: 20 });
    expect(c.data.cheapest_by_pack.product_id).toBe(PALOMA);
    expect(c.data.not_unit_comparable).toEqual([]);
    expect(p.vs_cheapest.piece_price_difference_cents).toBe(20);
    expect(c.facts).toContainEqual({ kind: "total", ref: `piece_difference:${PALOMA}`, cents: 20, label: "difference" });

    const s: Any = await search("toaletni papir", "2026-12-04");
    const row = s.data.results.find((x: Any) => x.product_id === PALOMA);
    expect(row.offer.derived_unit_price.cents).toBe(p.unit_price.cents);
  });

  it("kg / l products keep the printed / computed unit price and no piece pick", async () => {
    const c: Any = await T("compare_products").run({ product_ids: ["sveze-mleko-spar-3-5-pet-1l-4426", "trajno-pomursko-mleko-3-5-1l-4426"] } as Any, ctx("2026-12-04"));
    expect(c.ok).toBe(true);
    for (const r of c.data.products) expect(r.unit_price.per).toBe("l");
    expect(c.data.cheapest_by_piece).toBeNull();
  });
});

describe("P8 per_person", () => {
  it("perPerson rounds half up to whole cents", () => {
    expect(perPerson(1000, 3)).toEqual({ cents: 333, total_cents: 1000, count: 3, rounding: "half_up_to_cent" });
    expect(perPerson(1001, 2)!.cents).toBe(501);
    expect(perPerson(500, 0)).toBeNull();
  });

  it("price_basket returns per_person when servings are given, null otherwise", async () => {
    const line = { product_id: "sveze-mleko-spar-3-5-pet-1l-4426", packs: 3 };
    const r: Any = await T("price_basket").run({ lines: [line], servings: 4 } as Any, ctx("2026-12-04"));
    expect(r.ok).toBe(true);
    expect(r.data.per_person).toEqual(perPerson(r.data.total_cents, 4));
    expect(r.data.per_person.cents).toBe(r.data.servings.per_serving_cents);
    const none: Any = await T("price_basket").run({ lines: [line] } as Any, ctx("2026-12-04"));
    expect(none.data.per_person).toBeNull();
  });

  it("find_recipes returns per_person for the priced servings, with a ledger fact", async () => {
    const r: Any = await T("find_recipes").run({ query: "večerja", servings: 6 } as Any, ctx("2026-12-04"));
    expect(r.ok).toBe(true);
    expect(r.data.recipes.length).toBeGreaterThan(0);
    for (const d of r.data.recipes) {
      expect(d.per_person).toEqual(perPerson(d.total_cents, d.servings));
      expect(d.per_person.count).toBe(6);
      expect(r.facts).toContainEqual({ kind: "total", ref: `${d.recipe_id}:per_person`, cents: d.per_person.cents, label: "total" });
    }
  });
});

describe("P4 every tool's zod parse is idempotent", () => {
  const samples: Record<string, unknown[]> = {
    search_products: [
      { query: "mleko" },
      { query: " jogurt ", diet: "vegan", exclude_terms: "sladkor, kakav", banner: "all", max_price_cents: 0, sort: "price", limit: 5, offset: 0 },
      { query: "sir", diet: ["lactose_free", "none"], exclude_terms: ["a", "b"], include_expired: true, include_upcoming: null },
    ],
    get_product_details: [{ product_id: "x" }, { product_id: " y ", include_expired: true }],
    get_active_offers: [{}, { category: "", scope: null, sort: null }, { scope: "latest_archive", banner: "all", include_restricted: false, limit: 3, offset: 2 }],
    compare_products: [{ product_ids: ["a", "b"] }],
    find_alternatives: [{ product_id: "a", mode: "cheaper" }, { product_id: "a", mode: "vegan", banner: null, limit: 2 }],
    price_basket: [
      { lines: [{ product_id: "a", packs: 1 }] },
      { lines: [{ product_id: "a", packs: 2, grams: 0 }], budget_cents: 0, servings: 0, add_to_existing: null, existing_lines: [{ product_id: "b", packs: 1, grams: 500 }] },
      { lines: [{ product_id: "a", packs: 1, grams: 1500 }], budget_cents: 2000, servings: 4 },
    ],
    get_catalog_location: [{ product_id: "a" }, { product_id: "a", offer_id: "" }, { product_id: "a", offer_id: "o" }],
    find_recipes: [{ query: "" }, { query: "večerja", max_total_cents: 0, servings: 0 }, { query: "kosilo", max_total_cents: 1500, servings: 6 }],
  };

  it("covers every catalog tool", () => {
    expect(Object.keys(samples).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  for (const [name, inputs] of Object.entries(samples)) {
    it(`${name}: parse(parse(x)) equals parse(x)`, () => {
      const t = T(name);
      for (const x of inputs) {
        const once = t.parse(x);
        expect(once.ok, JSON.stringify(x)).toBe(true);
        if (!once.ok) continue;
        const twice = t.parse(once.value);
        expect(twice.ok, `${name} reparse ${JSON.stringify(once.value)}: ${twice.ok ? "" : twice.message}`).toBe(true);
        if (twice.ok) expect(twice.value).toEqual(once.value);
      }
    });
  }
});
