// S7 recovery lead R3 (product search): the match contract of search_products on the live dataset (current project,
// 7. 12. 2026). One case per contract state (full / partial / fuzzy / none) and per query category (exact, partial,
// absent, wrong kind, inflection, brand/variant, "brez X", short typo, dietary), asserting match_quality,
// unsatisfied_terms, did_you_mean, not_in_catalog and per-row confident / relation. Plus the two layers they rest on:
// L1 (parser: the word after "za" is a purpose modifier, never strict) and L2 (ranker: the head noun of a product).
// Deterministic: no network, no LLM.
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import type { SearchData, SearchResult } from "@/lib/assistant/v2/tools/searchProducts";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { parseQuery, type QueryTerm } from "@/lib/search/parser";
import { headStemsOf, rankProducts } from "@/lib/search/ranker";
import { DEV_AS_OF, devFold } from "./search-absent-probes.cases";

const search = createCatalogTools().find((t) => t.name === "search_products")!;
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: DEV_AS_OF, spPlus: false, savedProductIds: [] };

async function run(query: string): Promise<{ data: SearchData; rows: SearchResult[] }> {
  const parsed = search.parse({ query, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  const out = await search.run(parsed.value, ctx);
  if (!out.ok) throw new Error(`search failed: ${query}: ${JSON.stringify(out)}`);
  const data = out.data as SearchData;
  return { data, rows: [...data.results, ...(data.over_budget ?? [])] };
}
const name = (r: SearchResult) => devFold(r.name);

/** Invariants every answer must keep, whatever the query. */
function invariants(data: SearchData, rows: SearchResult[]) {
  const confident = rows.filter((r) => r.match.confident);
  for (const r of rows) expect(r.match.confident, r.name).toBe(r.match.relation === "full");
  if (data.match_quality === "full") {
    expect(confident.length).toBeGreaterThan(0);
    expect(data.unsatisfied_terms).toEqual([]);
  } else expect(confident).toEqual([]);
  if (data.match_quality === "none") expect(rows).toEqual([]);
  if (data.match_quality === "fuzzy") expect(rows.every((r) => r.match.relation === "fuzzy")).toBe(true);
  if (data.match_quality === "partial") expect(data.unsatisfied_terms.length).toBeGreaterThan(0);
  if (data.not_in_catalog) expect(confident).toEqual([]);
}

type Full = { q: string; cat: string; top: RegExp; never?: RegExp };
const FULL: Full[] = [
  { q: "mleko", cat: "exact", top: /mleko/ },
  { q: "pica", cat: "exact (purpose rows outranked)", top: /^pizza/ },
  { q: "ementalca", cat: "inflection (fleeting e)", top: /ementalec/ },
  { q: "zrezka", cat: "inflection (fleeting e)", top: /zrezk/ },
  { q: "keksi", cat: "inflection / synonym", top: /piskot|keks/ },
  { q: "mineralka", cat: "colloquial idiom", top: /mineraln/ },
  { q: "mleko brez laktoze", cat: "brez X (present)", top: /brez laktoze/ },
  { q: "brezglutenska moka", cat: "dietary adjective = brez X", top: /moka.*brez glutena/ },
  { q: "vegetarijanska pizza", cat: "dietary / variant", top: /pizza/ },
  { q: "milka", cat: "brand (never a diminutive of milo)", top: /milka/, never: /\bmilo\b/ },
];

describe("search contract: full", () => {
  for (const c of FULL)
    it(`${c.cat}: "${c.q}" → full, a confident row of the named kind in the top 3`, async () => {
      const { data, rows } = await run(c.q);
      invariants(data, rows);
      expect(data.match_quality).toBe("full");
      expect(data.not_in_catalog).toBe(false);
      expect(data.results.slice(0, 3).some((r) => r.match.confident && c.top.test(name(r))), data.results.map((r) => r.name).join(" | ")).toBe(true);
      // No confident look-alike (soap "milo" for the brand "milka").
      if (c.never) for (const r of data.results.filter((x) => x.match.confident)) expect(c.never.test(name(r)), name(r)).toBe(false);
    });

  // Ranker level: the tool's statusOrdered may still move a current related row above an expired confident one of the
  // same match band (matchBand has no confident component; chat-owned, filed in REQUESTS.md).
  it('ranker: confident hits come first, "pica" ranks the pizza before the pizza tray and the flour', () => {
    const hits = rankProducts(getCatalogRepository().listProducts(), parseQuery("pica"));
    expect(hits[0].confident).toBe(true);
    expect(devFold(hits[0].product.name)).toMatch(/^pizza/);
    const firstUnconfident = hits.findIndex((h) => !h.confident);
    if (firstUnconfident >= 0) expect(hits.slice(firstUnconfident).every((h) => !h.confident)).toBe(true);
  });
});

describe("search contract: partial", () => {
  it('related only: "pistacije" → partial, pistacije unsatisfied, rows are related (flavour), none confident', async () => {
    const { data, rows } = await run("pistacije");
    invariants(data, rows);
    expect(data.match_quality).toBe("partial");
    expect(data.unsatisfied_terms).toEqual(["pistacije"]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.match.relation !== "full")).toBe(true);
  });

  it('purpose phrase: "tablete za pomivalni stroj" → partial, the unmatched purpose words reported', async () => {
    const { data, rows } = await run("tablete za pomivalni stroj");
    invariants(data, rows);
    expect(data.match_quality).toBe("partial");
    expect(data.unsatisfied_terms).toEqual(expect.arrayContaining(["pomivalni", "stroj"]));
  });
});

describe("search contract: fuzzy", () => {
  it('transposition typo: "mlkeo" → fuzzy rows only, did_you_mean "mleko", term unsatisfied', async () => {
    const { data, rows } = await run("mlkeo");
    invariants(data, rows);
    expect(data.match_quality).toBe("fuzzy");
    expect(data.unsatisfied_terms).toEqual(["mlkeo"]);
    expect(data.did_you_mean).toBe("mleko");
    expect(rows.length).toBeGreaterThan(0);
  });

  it('short typo with no safe row: "mlko" → none, but did_you_mean "mleko" is offered', async () => {
    const { data, rows } = await run("mlko");
    invariants(data, rows);
    expect(data.match_quality).toBe("none");
    expect(data.did_you_mean).toBe("mleko");
  });
});

type None = { q: string; cat: string };
const NONE: None[] = [
  { q: "kumina", cat: "absent" },
  { q: "ribez", cat: "absent" },
  { q: "koper", cat: "absent" },
  { q: "veganski sir", cat: "dietary variant absent" },
  { q: "bio mleko", cat: "variant absent (no printed Bio milk)" },
  { q: "burger brez mesa", cat: "brez X absent" },
  { q: "jogurt brez laktoze", cat: "brez X absent" },
];

describe("search contract: none", () => {
  for (const c of NONE)
    it(`${c.cat}: "${c.q}" → nothing confident, never full`, async () => {
      const { data, rows } = await run(c.q);
      invariants(data, rows);
      expect(data.match_quality).not.toBe("full");
      expect(rows.filter((r) => r.match.confident)).toEqual([]);
    });

  it("absent single words say not_in_catalog with no spelling guess", async () => {
    for (const q of ["kumina", "ribez", "koper"]) {
      const { data } = await run(q);
      expect(data.match_quality, q).toBe("none");
      expect(data.not_in_catalog, q).toBe(true);
      expect(data.did_you_mean, q).toBeNull();
    }
  });
});

describe("L1 parser: purpose words", () => {
  type Word = Extract<QueryTerm, { kind: "word" }>;
  const terms = (q: string) => parseQuery(q).terms.filter((t): t is Word => t.kind === "word");

  it('the first word after "za" is a modifier and never strict', () => {
    const t = terms("tablete za pomivalni stroj");
    const purpose = t.find((x) => x.text === "pomivalni")!;
    expect(purpose.modifier).toBe(true);
    expect(purpose.strict).toBeFalsy();
    expect(t.find((x) => x.text === "stroj")!.strict).toBeFalsy();
    expect(t.find((x) => x.text === "tablete")!.modifier).toBeFalsy();
  });

  it('a free-from adjective reads as "brez X": the X is negated, the noun is not', () => {
    const t = terms("brezglutenska moka");
    expect(t.some((x) => x.negated && /^glut/.test(x.stem))).toBe(true);
    expect(t.find((x) => /^mok/.test(x.stem))!.negated).toBeFalsy();
  });
});

describe("L2 ranker: head nouns", () => {
  const products = getCatalogRepository().listProducts();
  const heads = (re: RegExp) => {
    const p = products.find((x) => re.test(devFold(x.name)));
    if (!p) throw new Error(`no product ${re}`);
    return headStemsOf(p);
  };

  it("the head is the product, not its flavour, purpose or brand", () => {
    expect(heads(/^panettone pistacija/)).toEqual(["panetton"]);
    expect(heads(/^pekac za pico/)).toEqual(["pekac"]);
    expect(heads(/^aparat za izdelavo jogurta/)).toEqual(["aparat"]);
    expect(heads(/^gazirana voda naravna mineralna/)).toEqual(["vod"]);
    expect(heads(/^jogurt oki doki/)).toEqual(["jogurt"]);
    expect(heads(/^pizza vegetariana/)).toContain("pizz");
  });

  it("fleeting-e forms are carried with the base: ementalec / zrezek", () => {
    expect(heads(/^sir ementalec/)).toEqual(expect.arrayContaining(["ementalec", "sir"]));
    expect(heads(/^telecji zrezki/)).toEqual(expect.arrayContaining(["zrezek", "zrezk"]));
  });
});
