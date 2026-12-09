import { describe, expect, it } from "vitest";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { fold } from "@/lib/search/normalize";
import { brandLexicon, parseQuery } from "@/lib/search/parser";
import { rankProducts } from "@/lib/search/ranker";
import { vocabulary } from "@/lib/search/suggest";

// Review S8 W1 M1 + L4: English kind keys must not hijack brand words or literal matches.
describe("S8 review M1/L4: English nouns never replace a brand or a literal match", () => {
  const products = getCatalogRepository().listProducts();
  const brands = brandLexicon(products);
  const vocab = vocabulary(products);
  // the same call shape as the production tool (searchProducts.ts)
  const search = (text: string) => rankProducts(products, parseQuery(text, { brands, vocabulary: vocab }));
  const isMilk = (name: string) => /\bmlek|mleko\b|\bmilk\b/.test(fold(name)) && !/milka/.test(fold(name));

  it.each(["milka", "Milka", "milko", "MILKA"])("'%s' returns no milk products (brand word, not the English 'milk')", (q) => {
    const hits = search(q);
    expect(hits.length, q).toBeGreaterThan(0);
    for (const h of hits) expect(isMilk(h.product.name), `${q}: ${h.product.name}`).toBe(false);
    expect(hits.slice(0, 3).every((h) => /milka/.test(fold(`${h.product.name} ${h.product.brand ?? ""}`))), q).toBe(true);
  });

  it("'milka' is not parsed into the milk kind", () => {
    const q = parseQuery("milka", { brands, vocabulary: vocab });
    expect(JSON.stringify(q.terms)).not.toMatch(/"mleko"/);
  });

  it("'coffee' still finds the literal 'Pocket Coffee'", () => {
    expect(search("coffee").some((h) => /pocket coffee/i.test(h.product.name))).toBe(true);
    expect(search("barcaffe coffee").some((h) => /pocket coffee/i.test(h.product.name))).toBe(true);
  });

  it("'fish fingers' keeps the literal reading and does not expand to every fish product", () => {
    const hits = search("fish fingers");
    expect(hits.length).toBeLessThanOrEqual(3);
    expect(hits.some((h) => /fingers/i.test(h.product.name))).toBe(true);
  });

  it("an English word only maps when the whole query is English nouns", () => {
    const en = parseQuery("cheese", { brands, vocabulary: vocab });
    expect(JSON.stringify(en.terms)).toMatch(/"sir"/);
    const mixed = parseQuery("fish fingers", { brands, vocabulary: vocab });
    expect(JSON.stringify(mixed.terms)).not.toMatch(/"riba"|"ribe"/);
  });
});

// Review S8 W1 L1: the vowel-slip fuzzy (one vowel substituted, same length) only applies when the
// query word has no literal neighbour in the catalogue and the slipped word is a real product kind
// with enough products. It must not turn 'most' into 'mast', 'tost'/'tast' into Pinsa (test/testo)
// or 'mant' into mint mouthwash, while 'kroh'/'krah' still reach bread and 'kiks' still reaches biscuits.
describe("S8 review L1: the vowel-slip fuzzy is restricted to real kinds", () => {
  const products = getCatalogRepository().listProducts();
  const brands = brandLexicon(products);
  const vocab = vocabulary(products);
  const search = (text: string) => rankProducts(products, parseQuery(text, { brands, vocabulary: vocab }));

  // Each hit must carry the typed word itself (or its accepted spelling: 'mošt' folds to 'most', 'tost' is toast);
  // before the fix these returned 'mast', Pinsa / sourdough kits ('testo') and After Eight / mint mouthwash ('mint').
  it.each([
    ["most", /\bmast/, /most/],
    ["tost", /pinsa|\btest/, /\bto?ast/],
    ["tast", /pinsa|\btest/, /tast/],
    ["mant", /mint|ustn|after eight/, /mant/],
  ])("'%s' does not slip to an unrelated product", (q, wrong, own) => {
    for (const h of search(q)) {
      const name = fold(h.product.name);
      expect(name, `${q}: ${h.product.name}`).not.toMatch(wrong);
      expect(name, `${q}: ${h.product.name}`).toMatch(own);
    }
  });

  it.each([
    ["kroh", /kruh|pekov/],
    ["krah", /kruh|pekov/],
    ["kiks", /keks/],
    ["jigurt", /jogurt/],
  ])("'%s' still reaches its kind through the vowel slip", (q, right) => {
    const hits = search(q);
    const kind = (h: (typeof hits)[number]) => fold([h.product.name, ...h.product.aliases, ...h.product.categories].join(" "));
    expect(hits.length, q).toBeGreaterThan(0);
    for (const h of hits.slice(0, 3)) expect(kind(h), `${q}: ${h.product.name}`).toMatch(right);
  });
});
