import { describe, expect, it } from "vitest";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { matchesDiet } from "@/lib/assistant/v2/tools/common";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { prefetchQuery } from "@/lib/search/query";
import { IDIOMS, fold } from "@/lib/search/normalize";

// Sprint 5 Change 7: retrieval. Colloquial / misspelt words reach printed products, the tool says when it guessed
// (did_you_mean, clarification) and when nothing in the catalog matches (not_in_catalog). Diets come only from
// printed markers.
const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const search = tools.find((x) => x.name === "search_products")!;
const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-12-04", spPlus: false, savedProductIds: [] as string[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
async function find(query: string): Promise<Any> {
  const r: Any = await search.run({ query, limit: 20, offset: 0 } as Any, ctx);
  expect(r.ok, `${query}: ${r.message ?? ""}`).toBe(true);
  return r.data;
}
const product = (id: string) => {
  const p = repo.listProducts().find((x) => x.id === id);
  if (!p) throw new Error(`no product ${id}`);
  return p;
};

describe("search_products retrieval hints", () => {
  it("kogurt reaches yogurts, flags the guess and suggests 'jogurt'", async () => {
    const d = await find("kogurt");
    expect(d.total).toBeGreaterThan(0);
    expect(d.results.filter((r: Any) => /jogurt/i.test(r.name)).length).toBeGreaterThanOrEqual(d.total - 1);
    expect(d.did_you_mean).toBe("jogurt");
    expect(d.suggest_clarification).toBe(true);
    expect(d.clarification).toEqual({ reason: "fuzzy_only", terms: ["kogurt"] });
    expect(d.not_in_catalog).toBe(false);
  });

  it("jogi is ambiguous: yogurt (colloquial) or the printed Jogi bed sheets", async () => {
    const d = await find("jogi");
    const names = d.results.map((r: Any) => r.name).join(" | ");
    expect(names).toMatch(/jogurt/i);
    expect(names).toMatch(/Jogi rjuha/);
    expect(d.clarification?.reason).toBe("ambiguous_word");
    expect(d.suggest_clarification).toBe(true);
  });

  it("spelling variants are not ambiguous (cola / kola)", async () => {
    for (const q of ["cola", "kola"]) {
      const d = await find(q);
      expect(d.total, q).toBeGreaterThan(0);
      expect(d.clarification, q).toBeNull();
    }
  });

  it("wc papir finds toilet paper", async () => {
    const d = await find("wc papir");
    expect(d.total).toBeGreaterThan(0);
    expect(d.results[0].name).toMatch(/toaletni papir/i);
  });

  it("'sir za na kruh' ranks sliced cheese first", async () => {
    const d = await find("sir za na kruh");
    expect(d.results[0].product_id).toBe("sir-jost-rezine-150g-4426");
  });

  it("'six pack pivo' reads as 6 x", async () => {
    const idioms = (t: string) => IDIOMS.reduce((acc, [re, rep]) => acc.replace(re, rep), ` ${fold(t)} `);
    expect(idioms("six pack pivo")).toMatch(/\b6 x\b/);
    expect(idioms("4 pack")).toMatch(/\b4 x\b/);
    const d = await find("six pack pivo");
    expect(d.results[0].product_id).toBe("tuborg-svetlo-pivo-6x05l-4426");
  });

  it("lomarance: corrected to pomarance, honestly not in the current catalog", async () => {
    const d = await find("lomarance");
    expect(d.did_you_mean).toBe("pomarance");
    expect(d.total).toBe(0);
    expect(d.not_in_catalog).toBe(true);
  });

  it("gibberish is not_in_catalog with no suggestion", async () => {
    const d = await find("xyzzyq");
    expect(d.total).toBe(0);
    expect(d.not_in_catalog).toBe(true);
    expect(d.did_you_mean).toBeNull();
    expect(d.clarification).toBeNull();
  });

  it("short words keep the first-letter guard (no fuzzy 'lleko' → mleko results)", async () => {
    const d = await find("lleko");
    expect(d.total).toBe(0);
    // The hint may still point at the printed word; it never becomes a result.
    expect(d.did_you_mean).toBe("mleko");
  });

  it("broad queries ask to narrow down", async () => {
    const d = await find("nekaj sladkega");
    expect(d.clarification?.reason).toBe("broad_query");
  });
});

describe("organic diet = printed Bio / Eko marker on food", () => {
  it("includes a printed Bio food", () => {
    expect(matchesDiet(product("bio-sojin-tofu-4326"), "organic")).toBe(true);
  });
  it("excludes hyphenated brand words and non-food", () => {
    expect(matchesDiet(product("vital-pure-bio-oxymel-kapljice-4426"), "organic")).toBe(false);
    expect(matchesDiet(product("corega-tablete-in-krema-mega0826"), "organic")).toBe(false);
  });
  it("never infers organic from an unmarked product", () => {
    expect(matchesDiet(product("sir-jost-rezine-150g-4426"), "organic")).toBe(false);
  });
});

describe("prefetchQuery", () => {
  it("keeps content words, budget and diet structure; drops greetings and filler", () => {
    expect(prefetchQuery("Živjo, a mi lahko poveš, če imate jogurt brez laktoze do 2 €?")).toBe("jogurt brez laktoze do 2 €");
    expect(prefetchQuery("rabil bi 2 kg krompirja za kosilo")).toBe("2 kg krompirja za kosilo");
    expect(prefetchQuery("pivo 6 pak pod 10 €")).toBe("pivo 6 pak pod 10 €");
  });
  it("keeps the 'za na kruh' idiom whole", () => {
    expect(prefetchQuery("Imate kaj za na kruh?")).toBe("za na kruh");
  });
  it("falls back to the message when nothing remains", () => {
    expect(prefetchQuery("hvala")).toBe("hvala");
    expect(prefetchQuery("Zivjoo, imate mleko?")).toBe("mleko");
  });
});

describe("get_active_offers category words (requests P1, P2)", () => {
  const offers = tools.find((x) => x.name === "get_active_offers")!;
  const run = async (category: string | null): Promise<Any> => offers.run({ category } as Any, ctx);
  it("generic 'all' words, '*' and blank mean every category", async () => {
    for (const c of ["vse", "all", "akcije", "deals", "popusti", "*", "", "   "]) {
      const r = await run(c);
      expect(r.ok, c).toBe(true);
      expect(r.data.category, c).toBeNull();
    }
  });
  it("English category words resolve to the Slovenian slug", async () => {
    const known = await repo.categories();
    const { resolveCategory } = await import("@/lib/assistant/v2/tools/activeOffers");
    expect(resolveCategory("fish", known)).toBe("ribe");
    expect(resolveCategory("milk", known)).toBe("mlecni-izdelki");
    expect(resolveCategory("drinks", known)).toBe("pijace");
    expect(resolveCategory("cheeses", known)).toBe("sir");
    expect(resolveCategory("chips", known)).toBe("grickalke");
    expect(resolveCategory("ribe", known)).toBe("ribe");
    const r = await run("fish");
    expect(r.ok).toBe(true);
    expect(r.data.category).toBe("ribe");
  });
});
