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
