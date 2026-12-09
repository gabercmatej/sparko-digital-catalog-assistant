import { describe, expect, it } from "vitest";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { editDistance, fold } from "@/lib/search/normalize";
import { brandLexicon, parseQuery } from "@/lib/search/parser";
import { droppedTerms, rankProducts } from "@/lib/search/ranker";
import type { Product } from "@/lib/types";

const product = (id: string, name: string, over: Partial<Product> = {}): Product => ({
  id,
  identityKey: id,
  name,
  brand: null,
  line: null,
  descriptor: null,
  packSize: "1 kos",
  quantity: null,
  categories: ["razno"],
  aliases: [],
  image: { src: `/p/${id}.webp`, width: 1, height: 1 },
  theme: null,
  editorialRank: 1,
  isNew: false,
  newSource: null,
  ...over,
});

const COLA = [
  product("coca-cola", "Coca-Cola Original", { brand: "Coca-Cola", categories: ["pijace"], packSize: "1,5 l", quantity: { amount: 1.5, unit: "l" }, editorialRank: 1 }),
  product("coca-cola-zero", "Coca-Cola Zero", { brand: "Coca-Cola", categories: ["pijace"], packSize: "1,5 l", quantity: { amount: 1.5, unit: "l" }, editorialRank: 5 }),
  product("budget-cola-zero", "S-Budget Cola Zero", { brand: "S-BUDGET", categories: ["pijace"], editorialRank: 2 }),
  product("pepsi", "Pepsi Max", { brand: "Pepsi", categories: ["pijace"] }),
];

describe("V2 search: parser", () => {
  it("'Mleko 3,5 %' is a percent attribute, never a price", () => {
    const q = parseQuery("Mleko 3,5 %");
    expect(q.terms).toContainEqual(expect.objectContaining({ kind: "percent", value: 3.5 }));
    expect(q.terms).toContainEqual(expect.objectContaining({ kind: "word", text: "mleko" }));
    expect(q.budgetCents).toBeNull();
  });

  it("'Ali bo kaj cenejšega od skute?' → cheaper_than skuta", () => {
    const q = parseQuery("Ali bo kaj cenejšega od skute?");
    expect(q.intent.kind).toBe("cheaper_than");
    expect(q.intent.kind === "cheaper_than" && fold(q.intent.target)).toMatch(/^skut/);
  });

  it("budgets only with currency (or explicit option); bare number is reported", () => {
    expect(parseQuery("čokolada do 5 €").budgetCents).toBe(500);
    expect(parseQuery("pivo pod 3 evre").budgetCents).toBe(300);
    const bare = parseQuery("sir do 5");
    expect(bare.budgetCents).toBeNull();
    expect(bare.uninterpreted.length).toBeGreaterThan(0);
    expect(parseQuery("sir do 5", { bareNumberIsBudget: true }).budgetCents).toBe(500);
  });

  it("sizes and cheapest intent", () => {
    const q = parseQuery("najcenejše mleko 1 l");
    expect(q.intent.kind).toBe("cheapest");
    expect(q.terms).toContainEqual(expect.objectContaining({ kind: "size", base: 1000, dim: "volume" }));
  });

  it("multipack tokens ('6x', '6x0,5', '6x0,5 l') are pack attributes, never dropped words", () => {
    for (const text of ["tuborg 6x", "tuborg 6x0,5", "tuborg 6 x 0,5 l"]) {
      const q = parseQuery(text);
      expect(q.terms, text).toContainEqual(expect.objectContaining({ kind: "pack", count: 6 }));
      expect(q.terms.filter((t) => t.kind === "word").map((t) => t.text), text).toEqual(["tuborg"]);
      expect(q.uninterpreted, text).toEqual([]);
    }
  });

  it("detects brand from lexicon", () => {
    const q = parseQuery("Coca Cola Zero", { brands: brandLexicon(COLA) });
    expect(q.brand).toBe("coca cola");
  });

  it("edit distance helper", () => {
    expect(editDistance("mlkeo", "mleko", 2)).toBeLessThanOrEqual(2);
    expect(editDistance("pivo", "sadje", 1)).toBeGreaterThan(1);
  });
});

describe("V2 search: ranker (fixture)", () => {
  it("'Coca Cola Zero' ranks Coca-Cola Zero first; plain Coca-Cola is not exact and reports zero unmatched", () => {
    const q = parseQuery("Coca Cola Zero", { brands: brandLexicon(COLA) });
    const hits = rankProducts(COLA, q);
    expect(hits[0].product.id).toBe("coca-cola-zero");
    expect(hits[0].exact).toBe(true);
    const plain = hits.find((h) => h.product.id === "coca-cola")!;
    expect(plain).toBeDefined();
    expect(plain.exact).toBe(false);
    expect(plain.unmatched).toContain("zero");
    expect(hits.find((h) => h.product.id === "pepsi")).toBeUndefined();
  });

  it("a missing variant word ranks below a cross-brand item that has it; exact stays honest", () => {
    const noOriginalZero = COLA.filter((p) => p.id !== "coca-cola-zero");
    const hits = rankProducts(noOriginalZero, parseQuery("Coca Cola Zero", { brands: brandLexicon(noOriginalZero) }));
    expect(hits.map((h) => h.product.id).slice(0, 2)).toEqual(["budget-cola-zero", "coca-cola"]);
    expect(hits.some((h) => h.exact)).toBe(false);
  });

  it("the relevance floor drops weak matches; floor: false keeps them", () => {
    const items = [
      product("aranzma", "Nagrobni aranžma", { categories: ["dom", "vrt"] }),
      product("desc-only", "Vaza", { descriptor: "za aranžma", categories: ["dom"] }),
    ];
    const q = parseQuery("nagrobni aranžma");
    expect(rankProducts(items, q).map((h) => h.product.id)).toEqual(["aranzma"]);
    expect(rankProducts(items, q, { floor: false }).map((h) => h.product.id)).toEqual(["aranzma", "desc-only"]);
  });

  it("droppedTerms lists words no hit matched", () => {
    const q = parseQuery("Coca Cola banana", { brands: brandLexicon(COLA) });
    const hits = rankProducts(COLA, q);
    expect(droppedTerms(q, hits)).toEqual(["banana"]);
  });
});

describe("V2 search: real catalog", () => {
  const repo = getCatalogRepository();
  const products = repo.listProducts();
  const brands = brandLexicon(products);
  const search = (text: string) => rankProducts(products, parseQuery(text, { brands }));

  it("'Mleko 3,5 %' finds the 3.5 % milk first", () => {
    const hits = search("Mleko 3,5 %");
    expect(hits[0].product.id).toBe("sveze-mleko-spar-3-5-pet-1l-4426");
  });

  it("'Coca Cola Zero' on real data (no Coca-Cola Zero in catalogs): plain Coca-Cola is never exact, reports zero unmatched", () => {
    const hits = search("Coca Cola Zero");
    expect(hits.some((h) => h.exact)).toBe(false);
    const plain = hits.find((h) => h.product.id === "coca-cola-original-2x15l-4426")!;
    expect(plain.exact).toBe(false);
    expect(plain.unmatched).toEqual(["zero"]);
    const budgetZero = hits.find((h) => h.product.id === "s-budget-cola-zero-4326")!;
    expect(budgetZero.unmatched).toEqual(["coca"]);
  });

  it("'Coca Cola Zero': S-Budget Cola Zero outranks plain Coca-Cola (variant beats brand)", () => {
    const ids = search("Coca Cola Zero").map((h) => h.product.id);
    expect(ids.indexOf("s-budget-cola-zero-4326")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("s-budget-cola-zero-4326")).toBeLessThan(ids.indexOf("coca-cola-original-2x15l-4426"));
  });

  it("'cenejše za na grob' returns grave flowers / arrangements, not mushrooms, appliances or Halloween", () => {
    const hits = search("cenejše za na grob");
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) {
      expect(h.product.id).not.toMatch(/gob|sesal|halloween|buc/);
      expect(h.product.categories).toContain("vrt");
    }
    expect(hits.some((h) => h.product.id.startsWith("nagrobni-aranzma"))).toBe(true);
  });

  it.each([
    ["piknik", /klobas|nabodal|cevapcic|pleskavic|pecenic|hrenov|kolin|frankfurter|oglje|raznjic/],
    ["žar", /zar|nabodal|cevapcic|pleskavic|pecenic|oglje|raznjic/],
  ])("occasion '%s' expands to fitting products", (query, re) => {
    const hits = search(query);
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits.slice(0, 8)) expect(fold(`${h.product.name} ${h.product.id}`), h.product.id).toMatch(re);
  });

  it("a query nothing relevant matches returns no hits instead of fuzzy noise", () => {
    expect(search("helikopter")).toEqual([]);
  });

  it("typos are tolerated and marked fuzzy", () => {
    const hits = search("mlkeo");
    expect(hits.length).toBeGreaterThan(0);
    expect(fold(hits[0].product.name)).toContain("mlek");
    expect(hits[0].fuzzy).toEqual(["mlkeo"]);
    expect(search("skuat").some((h) => h.product.id.includes("skuta"))).toBe(true);
  });

  it("a purpose word matches by category: 'krpe za čiščenje' leads with a cloth, not an alias-only mop set", () => {
    // Eval long-dom-170: the old ranker needed every word in the text, so only the mop set (named "za čiščenje") came back.
    const hits = search("krpe za čiščenje");
    expect(fold(hits[0].product.name)).toContain("krpa");
    expect(hits.some((h) => h.product.id === "vileda-krpa-actifibre-4426")).toBe(true);
  });

  it("multi-word queries prefer products matching all words", () => {
    const hits = search("bio skuta");
    expect(hits[0].product.id).toBe("bio-skuta-kocjancic-500g-4426");
    expect(hits[0].exact).toBe(true);
  });

  it.each([
    ["sir", "sir", 18],
    ["pivo", "pivo", 11],
    ["sadje", "sadje", 20],
  ])("category query '%s' returns the %s category", (query, category, count) => {
    const hits = search(query);
    const inCat = hits.filter((h) => h.product.categories.includes(category));
    expect(inCat.length).toBe(count);
    expect(hits[0].product.categories).toContain(category);
  });

  it("'kokakola' (one word, phonetic) finds Coca-Cola via the synonym lexicon", () => {
    const hits = search("kokakola");
    expect(hits[0].product.id).toMatch(/cola/);
    expect(hits.slice(0, 4).every((h) => /cola/.test(h.product.id))).toBe(true);
  });

  it("request framing words ('ideja', 'predlog', 'nekaj') are filler, not search terms", () => {
    const q = parseQuery("ideja za nekaj sladkega", { brands });
    expect(q.terms.map((t) => t.text)).toEqual(["sladkega"]);
  });

  it("variantMatch: exact when every asked attribute is present, partial with the missing ones listed", () => {
    const hits = search("mleko 3,5 % 1 l");
    expect(hits[0].variantMatch).toBe("exact");
    expect(hits[0].missingAttributes).toEqual([]);
    const partial = hits.find((h) => h.variantMatch === "partial");
    expect(partial).toBeDefined();
    expect(partial!.missingAttributes.length).toBeGreaterThan(0);
    for (const h of search("skuta")) expect(h.variantMatch).toBe("exact");
  });

  it("a produce word never matches another fruit through a shared alias prefix (jagode ≠ maline)", () => {
    for (const h of search("jagode")) expect(fold(h.product.name)).not.toMatch(/malin/);
  });

  it("head noun beats an ingredient mention: 'čokolada' ranks chocolates above products merely containing chocolate", () => {
    const top = search("čokolada").slice(0, 5);
    for (const h of top) expect(fold(h.product.name), h.product.id).toMatch(/cokolad/);
    expect(top.every((h) => !/kosmic|keks|jogurt|sladoled/.test(fold(h.product.name)))).toBe(true);
  });

  it("English kind nouns map to the Slovenian kind word (cheese → sir, bread → kruh)", () => {
    for (const [en, sl] of [["cheese", "sir"], ["bread", "kruh"], ["yogurt", "jogurt"]] as const) {
      const hits = search(en);
      expect(hits.length, en).toBeGreaterThan(0);
      expect(hits.slice(0, 3).every((h) => fold(h.product.name).includes(sl)), en).toBe(true);
    }
  });

  it("a short word with one vowel typed for another finds the kind (kroh → kruh) but is not stretched to other words", () => {
    const hits = search("kroh");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.slice(0, 5).some((h) => /kruh|hleb|pogac|toast/.test(fold(h.product.name)))).toBe(true);
    // a 5-letter brand-like word two letters from a stem stays unmatched
    for (const h of search("pepsi")) expect(fold(h.product.name)).not.toMatch(/pops/);
  });

  // Review S8 W1 L2 (spec change of this sprint's own b5a3502 test): a bare decimal beside a dairy word is ambiguous
  // (price, volume, pack size) and is no longer read as fat; a fat word written instead of '%' still is.
  it("a fat figure beside a dairy word is the percent attribute only with '%' or a fat word ('mleko 3,5 m.m.')", () => {
    for (const text of ["mleko 3,5 m.m.", "mleko 3,5 m. m.", "mleko 3,5 % m.m."]) {
      const q = parseQuery(text, { brands });
      expect(q.terms, text).toContainEqual(expect.objectContaining({ kind: "percent", value: 3.5 }));
      expect(q.uninterpreted, text).toEqual([]);
      expect(search(text)[0].variantMatch, text).toBe("exact");
    }
    // a bare decimal is not a fat figure, with or without a dairy word
    for (const text of ["mleko 3,5", "vijak 2,5"]) expect(parseQuery(text, { brands }).terms.some((t) => t.kind === "percent"), text).toBe(false);
  });

  const PERF_RATIO_BOUND = 10;
  const PERF_QUERIES = ["Coca Cola Zero", "Mleko 3,5 %", "Ali bo kaj cenejšega od skute?", "mlkeo", "sir", "pivo", "sadje", "bio skuta", "čokolada do 5 €", "kava v zrnju 1 kg"];

  // Reference workload: a naive fold()+includes scan of every product name for the same queries. It scales with the
  // machine's current speed and load exactly like the search does, so search/reference is load-independent.
  const referenceScan = (q: string) => {
    const needle = fold(q);
    let n = 0;
    for (const p of products) if (fold(p.name).includes(needle)) n++;
    return n;
  };

  it(`stays under 60 ms per query (20 ms when SPARKO_PERF_STRICT=1) over ${products.length} products`, () => {
    expect(products.length).toBeGreaterThanOrEqual(700);
    search("warm up");
    // Best of several warm rounds: a parallel vitest run shares the CPU, and only the quietest round says what the
    // search costs. The 20 ms budget is a quiet-machine number: SPARKO_PERF_STRICT=1 (run alone) enforces it as is,
    // a loaded default run only guards against a gross regression (3x).
    const rounds: number[] = [];
    for (let r = 0; r < 5; r++) {
      const t0 = performance.now();
      for (let i = 0; i < 2; i++) for (const q of PERF_QUERIES) search(q);
      rounds.push((performance.now() - t0) / (2 * PERF_QUERIES.length));
    }
    const perQuery = Math.min(...rounds);
    console.info(`[v2-search] ${perQuery.toFixed(2)} ms/query (best of ${rounds.length} rounds) over ${products.length} products`);
    expect(perQuery).toBeLessThan(process.env.SPARKO_PERF_STRICT === "1" ? 20 : 60);
  });

  it("search cost relative to a naive reference scan stays bounded (load-independent)", () => {
    search("warm up");
    for (const q of PERF_QUERIES) referenceScan(q);
    // Search and reference are timed back to back in every round, so a loaded machine slows both. The best round's
    // ratio search/reference is the quiet figure.
    const ratios: number[] = [];
    for (let r = 0; r < 15; r++) {
      const t0 = performance.now();
      for (const q of PERF_QUERIES) search(q);
      const tSearch = performance.now() - t0;
      const t1 = performance.now();
      for (let i = 0; i < 4; i++) for (const q of PERF_QUERIES) referenceScan(q);
      const tRef = (performance.now() - t1) / 4;
      ratios.push(tSearch / Math.max(tRef, 1e-6));
    }
    const best = Math.min(...ratios);
    console.info(`[v2-search] search/reference ratio ${best.toFixed(1)} (best of ${ratios.length} rounds)`);
    // BOUND = 10, derived from measurement (best of 15 rounds, 742 products): quiet single-file runs gave 3.2-5.2
    // (median about 4.4), a full `vitest run tests/unit` under load gave 3.5. 10 is about 2x the quiet figure, so a
    // search that became 2x slower relative to the reference fails even on a busy machine, while timer noise does not.
    expect(best).toBeLessThan(PERF_RATIO_BOUND);
  });
});
