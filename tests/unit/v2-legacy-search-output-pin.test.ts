// R6-02 pin: the search_products tool OUTPUT the legacy pipeline (pipeline != core) hands its model equals the 41f5bd0
// shape and semantics, measured at runtime on the pinned unit dataset (V3.1, 28. 10. 2026; vitest.config.ts):
//   1. key sets: top-level keys (in 41f5bd0 order) and the 7 match keys of 41f5bd0; no match.confident / weak_terms /
//      relation, no match_quality / unsatisfied_terms;
//   2. dropped_terms: the 41f5bd0 rule (the parsed terms no kept row matched; every term when nothing is kept), no
//      S7 variant-only narrowing;
//   3. row order: the 41f5bd0 order (rank order, no S7 status / confidence reorder inside a match band).
// The legacy engine marks its tool context with legacySurfaceContext (engine.ts); core does not, and keeps the S7 shape.
// What still differs from 41f5bd0 under legacy (the shared search engine, the fallback wording, pdf_url blanking; spPlus
// is unchanged) is listed in handover/s7/recovery/R1-legacy-contract.md. Deterministic: no network, no LLM.
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { legacySurfaceContext } from "@/lib/assistant/v2/tools/common";
import { statusOrdered, type LegacySearchData, type SearchData } from "@/lib/assistant/v2/tools/searchProducts";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { brandLexicon, parseQuery } from "@/lib/search/parser";
import { rankProducts } from "@/lib/search/ranker";
import { vocabulary } from "@/lib/search/suggest";

const AS_OF = "2026-10-28"; // tests/unit/setup.ts TEST_NOW: every V3.1 catalog is current
const search = createCatalogTools().find((t) => t.name === "search_products")!;
const coreCtx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: AS_OF, spPlus: false, savedProductIds: [] };
const legacyCtx = legacySurfaceContext(coreCtx);

/** SearchData keys at 41f5bd0, in declaration order (git show 41f5bd0:src/lib/assistant/v2/tools/searchProducts.ts). */
const KEYS_41F5BD0 = [
  "query", "intent", "sort", "diversified", "results", "total", "offset", "dropped_terms", "over_budget", "ignored_words",
  "applied_filters", "excluded", "unit_sort", "reason", "next_catalog", "did_you_mean", "suggest_clarification",
  "clarification", "not_in_catalog", "brand", "brand_unmatched",
];
const MATCH_KEYS_41F5BD0 = ["score", "matched", "unmatched", "fuzzy", "exact", "variant_match", "missing_attributes"];
const S7_ONLY_TOP = ["match_quality", "unsatisfied_terms"];
const S7_ONLY_MATCH = ["confident", "weak_terms", "relation"];

type Input = { query: string; limit?: number; include_expired?: boolean; max_price_cents?: number; sort?: string };
async function runBoth(input: Input) {
  const parsed = search.parse({ limit: 20, ...input });
  if (!parsed.ok) throw new Error(`parse failed: ${input.query}`);
  const legacy = await search.run(parsed.value, legacyCtx);
  const core = await search.run(parsed.value, coreCtx);
  if (!legacy.ok || !core.ok) throw new Error(`search failed: ${input.query}`);
  return { legacy: legacy.data as LegacySearchData, core: core.data as SearchData, limit: (parsed.value as { limit: number }).limit };
}

let parseCache: { products: Awaited<ReturnType<ReturnType<typeof getCatalogRepository>["listProducts"]>> } | null = null;
async function parsedAndHits(query: string) {
  parseCache ??= { products: await getCatalogRepository().listProducts() };
  const { products } = parseCache;
  const parsed = parseQuery(query, { brands: brandLexicon(products), vocabulary: vocabulary(products) });
  return { parsed, hits: rankProducts(products, parsed) };
}

// The S7 variant-only case: the product exists, the asked variant does not (S7 core drops only the variant word).
const VARIANT_ABSENT = ["bio vino", "light vino", "zero keksi", "bio keksi", "bio šopek"];
// include_expired mixes current and expired offers inside one match band: the S7 status reorder changes the order.
const MIXED_STATUS = ["vino", "keksi", "file", "voda", "klobasa"];
// Normal, inflected, multi-word, broad, absent, variant-absent, budget, sorted and expired-inclusive queries.
const QUERIES: Input[] = [
  { query: "mleko" }, { query: "kruh" }, { query: "pivo" }, { query: "čokolada" }, { query: "mlečna" }, { query: "sadje" },
  { query: "nekaj sladkega" }, { query: "light jogurt" }, { query: "coca cola zero" }, { query: "xyzzy" },
  ...VARIANT_ABSENT.map((query) => ({ query })), ...MIXED_STATUS.map((query) => ({ query, include_expired: true })),
  { query: "kava do 1 €" }, { query: "pivo do 0,5 €" }, { query: "sir", max_price_cents: 50 }, { query: "najcenejše mleko" },
  { query: "pivo", sort: "price" }, { query: "jogurt", sort: "unit_price" },
];

describe("R6-02 legacy search_products output = 41f5bd0 shape", () => {
  it.each(QUERIES.map((q) => [JSON.stringify(q), q] as const))("key sets %s", async (_label, input) => {
    const { legacy, core, limit } = await runBoth(input);
    const keys = Object.keys(legacy);
    expect(keys).toEqual(KEYS_41F5BD0.filter((k) => keys.includes(k)));
    for (const k of S7_ONLY_TOP) expect(legacy).not.toHaveProperty(k);
    for (const row of [...legacy.results, ...(legacy.over_budget ?? [])]) {
      expect(Object.keys(row.match)).toEqual(MATCH_KEYS_41F5BD0);
      for (const k of S7_ONLY_MATCH) expect(row.match).not.toHaveProperty(k);
    }
    // The projection drops only the S7 keys: the core rows carry the same row keys and (whole list on the page, so the
    // order rule cannot move a row across the page edge) the same set of products.
    expect(keys).toEqual(Object.keys(core).filter((k) => !S7_ONLY_TOP.includes(k)));
    const ids = (rows: { product_id: string }[]) => rows.map((r) => r.product_id).sort();
    if (legacy.total <= limit) expect(ids(legacy.results)).toEqual(ids(core.results));
    if (core.results[0]) expect(Object.keys(legacy.results[0])).toEqual(Object.keys(core.results[0]));
  });

  it.each(QUERIES.map((q) => [JSON.stringify(q), q] as const))("dropped_terms rule %s", async (_label, input) => {
    const { legacy, limit } = await runBoth(input);
    const { parsed } = await parsedAndHits(input.query);
    const terms = parsed.terms.map((t) => t.text);
    const noMatch = legacy.dropped_terms.filter((d) => d.reason === "no_match").map((d) => d.term);
    const overBudget = legacy.dropped_terms.filter((d) => d.reason === "over_budget").map((d) => d.term);
    expect(legacy.dropped_terms.filter((d) => d.reason === "uninterpreted").map((d) => d.term)).toEqual(parsed.uninterpreted);
    if (legacy.results.length === 0) {
      // 41f5bd0: nothing kept, so every parsed term is dropped (over_budget when an over-budget row matched it).
      const overMatched = new Set((legacy.over_budget ?? []).flatMap((r) => r.match.matched));
      expect(noMatch).toEqual(terms.filter((t) => !overMatched.has(t)));
      expect(overBudget).toEqual(terms.filter((t) => overMatched.has(t)));
    } else if (legacy.total <= limit) {
      // The whole kept set is on the page: dropped = parsed terms no kept row matched.
      const matched = new Set(legacy.results.flatMap((r) => r.match.matched));
      expect([...noMatch, ...overBudget].sort()).toEqual(terms.filter((t) => !matched.has(t)).sort());
    }
  });

  it("variant-absent queries drop every term under legacy (41f5bd0), only the variant under core (S7)", async () => {
    let differs = 0;
    for (const query of VARIANT_ABSENT) {
      const { legacy, core } = await runBoth({ query });
      expect(legacy.results).toEqual([]);
      const { parsed } = await parsedAndHits(query);
      expect(legacy.dropped_terms.map((d) => d.term)).toEqual([...parsed.terms.map((t) => t.text), ...parsed.uninterpreted]);
      if (core.dropped_terms.length < legacy.dropped_terms.length) differs++;
    }
    expect(differs).toBe(VARIANT_ABSENT.length); // the projection is live, not a no-op
  });

  it("row order is the 41f5bd0 order: core = statusOrdered(legacy), and legacy differs for at least one query", async () => {
    let differs = 0;
    for (const query of MIXED_STATUS) {
      const { legacy, core } = await runBoth({ query, include_expired: true });
      expect(legacy.diversified).toBe(false);
      expect(legacy.total).toBeLessThanOrEqual(20); // whole list on the page, so the page order is the list order
      const { hits } = await parsedAndHits(query);
      const hitOf = new Map(hits.map((h) => [h.product.id, h]));
      const rows = legacy.results.map((r) => ({ id: r.product_id, view: { status: r.offer.status }, hit: hitOf.get(r.product_id)! }));
      expect(rows.every((r) => r.hit)).toBe(true);
      expect(statusOrdered(rows, true).map((r) => r.id)).toEqual(core.results.map((r) => r.product_id));
      if (legacy.results.some((r, i) => r.product_id !== core.results[i].product_id)) differs++;
    }
    expect(differs).toBe(MIXED_STATUS.length);
  });

  it("simple queries keep plain rank order under legacy (41f5bd0: no reorder after the ranker)", async () => {
    for (const query of ["kruh", "pivo", "pica", "maslo", "pralni prašek"]) {
      const { legacy } = await runBoth({ query });
      const { hits } = await parsedAndHits(query);
      const rank = new Map(hits.map((h, i) => [h.product.id, i]));
      const order = legacy.results.map((r) => rank.get(r.product_id)!);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
  });

  it("core keeps the S7 shape (match_quality, unsatisfied_terms, match.confident / weak_terms / relation)", async () => {
    const { core } = await runBoth({ query: "kruh" });
    expect(core).toHaveProperty("match_quality");
    expect(core).toHaveProperty("unsatisfied_terms");
    for (const k of S7_ONLY_MATCH) expect(core.results[0].match).toHaveProperty(k);
  });
});
