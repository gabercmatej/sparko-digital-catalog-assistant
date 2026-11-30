import { describe, expect, it } from "vitest";
import type { ToolContext, ToolErr, ToolOk, ToolResult } from "@/lib/assistant/v2/contracts";
import { CATALOG_TOOLS, createCatalogTools, getTool } from "@/lib/assistant/v2/tools";
import { countUnions, registryUnionCount, s, STRICT_UNION_BUDGET, strictSchemaProblems } from "@/lib/assistant/v2/tools/schema";
import { getCatalogRepository, JsonCatalogRepository } from "@/lib/catalog/repository";
import type { Catalog, Offer, Placement, Product } from "@/lib/types";

const catalog = (id: string, over: Partial<Catalog> = {}): Catalog => ({
  id,
  retailer: "spar",
  title: `Katalog ${id}`,
  issueLabel: "1/26",
  publishedDate: "2026-11-01",
  validFrom: "2026-11-01",
  validTo: "2026-11-10",
  validityNote: null,
  pageRules: [],
  availability: null,
  homeOrder: 1,
  sourceFile: `${id}.pdf`,
  pdfUrl: `/pdf/${id}.pdf`,
  pageCount: 4,
  cover: { src: "/c.webp", width: 1, height: 1 },
  pages: [],
  ...over,
});
const product = (id: string, over: Partial<Product> = {}): Product => ({
  id,
  identityKey: id,
  name: id,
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
const offer = (id: string, productId: string, catalogId: string, over: Partial<Offer> = {}): Offer => ({
  id,
  productId,
  catalogId,
  priceCents: 100,
  priceUnit: "pack",
  priceKind: "catalog_price",
  regularPriceCents: null,
  discountPercent: null,
  unitPrice: null,
  conditions: { spPlusRequired: false, couponRequired: false, note: null },
  validity: { status: "catalog_default", from: null, to: null },
  availability: { restricted: false, note: null },
  verification: { status: "verified", checkedOn: "2026-11-01" },
  ...over,
});
const placement = (offerId: string, catalogId: string, page: number): Placement => ({
  id: `pl-${offerId}-${page}`,
  offerId,
  catalogId,
  pdfPageIndex: page - 1,
  pdfPageNumber: page,
  printedPageLabel: String(page),
  bbox: { x: 0, y: 0, width: 0.5, height: 0.5 },
});

function fixture() {
  const cA = catalog("a", { pageRules: [{ pdfPages: [3], printedLabels: ["3"], from: "2026-11-01", to: "2026-11-20" }] });
  const cB = catalog("b", { retailer: "interspar", homeOrder: 2 });
  const cNext = catalog("next", { validFrom: "2026-11-11", validTo: "2026-11-17", homeOrder: 3 });
  const products = [
    product("x-a", { identityKey: "x", categories: ["sir"] }),
    product("x-b", { identityKey: "x", categories: ["sir"] }),
    product("own-dates"),
    product("page-rule"),
    product("restricted"),
    product("future"),
  ];
  const offers = [
    offer("o-x-a", "x-a", "a", { priceCents: 300 }),
    offer("o-x-b", "x-b", "b", { priceCents: 250 }),
    offer("o-own", "own-dates", "a", { validity: { status: "explicit", from: "2026-11-03", to: "2026-11-05" } }),
    offer("o-rule", "page-rule", "a"),
    offer("o-restr", "restricted", "b", { availability: { restricted: true, note: "Samo DESPAR Koper" } }),
    offer("o-future", "future", "next"),
  ];
  const placements = [placement("o-rule", "a", 3), placement("o-x-a", "a", 2), placement("o-x-a", "a", 1)];
  return new JsonCatalogRepository({ catalogs: [cA, cB, cNext], products, offers, placements });
}

const ctx = (asOf: string, over: Partial<ToolContext> = {}): ToolContext => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [], ...over });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyData = any;
function okRes(r: ToolResult<unknown>): ToolOk<AnyData> {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.message}`);
  return r as ToolOk<AnyData>;
}
function errRes(r: ToolResult<unknown>): ToolErr {
  if (r.ok) throw new Error("expected error");
  return r;
}
async function call(tools: ReturnType<typeof createCatalogTools>, name: string, raw: unknown, c: ToolContext): Promise<ToolResult<unknown>> {
  const t = tools.find((x) => x.name === name)!;
  return (await t.run(raw, c)) as ToolResult<unknown>;
}

const ALL = ["search_products", "get_product_details", "get_active_offers", "compare_products", "find_alternatives", "price_basket", "get_catalog_location", "find_recipes"];

describe("V2 tools: schemas", () => {
  it("registers all eight catalog tools with strict-mode compatible schemas", () => {
    expect(CATALOG_TOOLS.map((t) => t.name).sort()).toEqual([...ALL].sort());
    for (const t of CATALOG_TOOLS) expect(strictSchemaProblems(t.inputSchema), t.name).toEqual([]);
    expect(getTool("price_basket")?.name).toBe("price_basket");
  });

  it("catalog tools use no union parameters, leaving the 16-union strict budget to update_session", () => {
    expect(STRICT_UNION_BUDGET).toBe(16);
    expect(registryUnionCount(CATALOG_TOOLS)).toBeLessThanOrEqual(STRICT_UNION_BUDGET);
    expect(registryUnionCount(CATALOG_TOOLS)).toBe(0);
  });

  it("nullableEnum emits anyOf; type array + enum is flagged", () => {
    const ne = s.nullableEnum(["a", "b"], "x");
    expect(ne).toMatchObject({ anyOf: [{ type: "string", enum: ["a", "b"] }, { type: "null" }] });
    expect(countUnions(s.object({ e: ne }))).toBe(1);
    expect(strictSchemaProblems(s.object({ e: ne }))).toEqual([]);
    const bad = { type: "object", properties: { e: { type: ["string", "null"], enum: ["a", null] } }, required: ["e"], additionalProperties: false };
    expect(strictSchemaProblems(bad).join(" ")).toMatch(/type array combined with enum/);
  });

  it("userId / conversationId are never tool parameters", () => {
    for (const t of CATALOG_TOOLS) {
      const json = JSON.stringify(t.inputSchema).toLowerCase();
      expect(json).not.toMatch(/user_?id|conversation_?id/);
    }
  });
});

describe("V2 tools: input validation", () => {
  const tools = createCatalogTools(fixture());
  const c = ctx("2026-11-04");

  it.each([
    ["search_products", { query: "x", limit: 0 }],
    ["search_products", { query: "x", limit: 21 }],
    ["search_products", { query: "x", extra: true }],
    ["search_products", { query: "" }],
    ["get_active_offers", { offset: 501 }],
    ["price_basket", { lines: [{ product_id: "x-a", packs: 100 }] }],
    ["price_basket", { lines: [{ product_id: "x-a", packs: 1.5 }] }],
    ["price_basket", { lines: [] }],
    ["compare_products", { product_ids: ["x-a"] }],
    ["find_alternatives", { product_id: "x-a", mode: "pricier" }],
  ])("%s rejects %j as invalid_input", async (name, raw) => {
    expect(errRes(await call(tools, name, raw, c)).code).toBe("invalid_input");
  });

  it("nullable optionals accept null and missing", async () => {
    okRes(await call(tools, "get_active_offers", { category: null, banner: null, sort: null, include_restricted: null, limit: null, offset: null }, c));
    okRes(await call(tools, "get_active_offers", {}, c));
  });

  it("invalid asOf is refused, never clamped", async () => {
    for (const asOf of ["", "30.11.2026", "2026-02-30"]) expect(errRes(await call(tools, "get_active_offers", {}, ctx(asOf))).code).toBe("invalid_input");
  });
});

describe("V2 tools: validity (fixture)", () => {
  const tools = createCatalogTools(fixture());
  const offerIds = async (asOf: string, raw: object = {}) =>
    okRes(await call(tools, "get_active_offers", { limit: 30, ...raw }, ctx(asOf))).data.results.map((r: AnyData) => r.offer.offer_id).sort();

  it("valid_to day is active, the next day is not", async () => {
    expect(await offerIds("2026-11-10")).toContain("o-x-b");
    const next = await offerIds("2026-11-11");
    expect(next).not.toContain("o-x-a");
    expect(next).not.toContain("o-x-b");
    expect(next).toContain("o-future");
  });

  it("no active offers -> unavailable with next_catalog hint", async () => {
    const e = errRes(await call(tools, "get_active_offers", {}, ctx("2026-10-20")));
    expect(e.code).toBe("unavailable");
    expect((e.hint as AnyData).next_catalog.catalog_id).toBe("a");
    const none = errRes(await call(tools, "get_active_offers", {}, ctx("2026-12-01")));
    expect((none.hint as AnyData).next_catalog).toBeNull();
  });

  it("restricted offers are flagged and droppable", async () => {
    const all = okRes(await call(tools, "get_active_offers", { limit: 30 }, ctx("2026-11-04"))).data.results;
    expect(all.find((r: AnyData) => r.offer.offer_id === "o-restr").offer.restriction).toBe("Samo DESPAR Koper");
    expect(await offerIds("2026-11-04", { include_restricted: false })).not.toContain("o-restr");
  });

  it("dedupes by identityKey (cheaper current offer wins)", async () => {
    const sir = okRes(await call(tools, "get_active_offers", { category: "sir" }, ctx("2026-11-04"))).data.results;
    expect(sir.map((r: AnyData) => r.offer.offer_id)).toEqual(["o-x-b"]);
  });

  it("successful results echo asOf and start with an as_of date fact", async () => {
    const r = okRes(await call(tools, "get_active_offers", {}, ctx("2026-11-04")));
    expect(r.asOf).toBe("2026-11-04");
    expect(r.facts[0]).toMatchObject({ kind: "date", iso: "2026-11-04" });
  });

  it("get_catalog_location: page + catalog; wrong ids", async () => {
    const loc = okRes(await call(tools, "get_catalog_location", { product_id: "x-a", offer_id: null }, ctx("2026-11-04"))).data;
    expect(loc).toMatchObject({ offer_id: "o-x-a", status: "current", catalog: { catalog_id: "a", pdf_url: "/pdf/a.pdf" } });
    expect(loc.placements.map((p: AnyData) => p.pdf_page_number)).toEqual([1, 2]);
    expect(errRes(await call(tools, "get_catalog_location", { product_id: "nope", offer_id: null }, ctx("2026-11-04"))).code).toBe("not_found");
    expect(errRes(await call(tools, "get_catalog_location", { product_id: "x-a", offer_id: "o-x-b" }, ctx("2026-11-04"))).code).toBe("invalid_input");
    expect(errRes(await call(tools, "get_catalog_location", { product_id: "restricted", offer_id: null }, ctx("2026-11-04"))).code).toBe("unavailable");
  });
});

describe("V2 tools: real catalog (asOf 2026-10-30)", () => {
  const repo = getCatalogRepository();
  const tools = createCatalogTools(repo);
  const c = ctx("2026-10-30");
  const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
  const COLA = "coca-cola-original-2x15l-4426";
  const OLD_SKUTA = "nepasirana-skuta-500g-4326";

  it("search: milk 3,5 % first with a current offer", async () => {
    const d = okRes(await call(tools, "search_products", { query: "Mleko 3,5 %" }, c)).data;
    expect(d.results[0].product_id).toBe(MILK);
    expect(d.results[0].offer.status).toBe("current");
    expect(d.results[0].offer.price_cents).toBe(119);
  });

  it("search 'Coca Cola Zero' shows no non-zero cola (no current zero offer → empty, zero in dropped_terms)", async () => {
    const d = okRes(await call(tools, "search_products", { query: "Coca Cola Zero" }, c)).data;
    expect(d.results).toEqual([]);
    expect(JSON.stringify(d.dropped_terms)).toMatch(/zero/);
  });

  it("search 'Coca Cola Zero': S-Budget Cola Zero before plain Coca-Cola", async () => {
    // The S-Budget offer ended 2026-10-27, so it only shows with include_expired (and is then marked expired).
    const all = okRes(await call(tools, "search_products", { query: "Coca Cola Zero", include_expired: true }, c)).data.results;
    expect(all[0].product_id).toBe("s-budget-cola-zero-4326");
    expect(all[0].offer.status).toBe("expired");
    expect(all.some((r: AnyData) => r.match.exact)).toBe(false);
  });

  it("search 'cenejše za na grob' returns no mushrooms, vacuum cleaners or Halloween items", async () => {
    const d = okRes(await call(tools, "search_products", { query: "cenejše za na grob", limit: 20 }, c)).data;
    expect(d.results.length).toBeGreaterThan(0);
    for (const r of d.results) {
      expect(r.product_id).not.toMatch(/gob|sesal|halloween|buc/);
      expect(r.attributes.categories).toContain("vrt");
    }
  });

  it("search with nothing relevant: ok, empty results, honest dropped_terms", async () => {
    const r = okRes(await call(tools, "search_products", { query: "helikopter" }, c));
    expect(r.data.results).toEqual([]);
    expect(r.data.total).toBe(0);
    expect(r.data.dropped_terms).toEqual([{ term: "helikopter", reason: "no_match" }]);
  });

  it("sentinels: max_price_cents 0, diet [], banner 'all', category '' mean no filter", async () => {
    const a = okRes(await call(tools, "search_products", { query: "mleko", max_price_cents: 0, diet: [], exclude_terms: [], banner: "all" }, c)).data;
    const b = okRes(await call(tools, "search_products", { query: "mleko" }, c)).data;
    expect(a.total).toBe(b.total);
    expect(a.applied_filters.max_price_cents).toBeNull();
    expect(a.applied_filters.banner).toBeNull();
    const o1 = okRes(await call(tools, "get_active_offers", { category: "", banner: "all" }, c)).data;
    const o2 = okRes(await call(tools, "get_active_offers", {}, c)).data;
    expect(o1.total).toBe(o2.total);
  });

  it("find_alternatives for a grave arrangement stays with flowers / arrangements", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: "nagrobni-aranzma-4426", mode: "similar", limit: 10 }, c)).data;
    for (const r of d.results) {
      expect(r.product_id).not.toMatch(/halloween|buc|gob|sesal/);
      expect(r.attributes.categories).toContain("vrt");
    }
  });

  it("expired offers only with include_expired, marked expired", async () => {
    expect(errRes(await call(tools, "get_product_details", { product_id: OLD_SKUTA, include_expired: false }, c)).code).toBe("unavailable");
    const d = okRes(await call(tools, "get_product_details", { product_id: OLD_SKUTA, include_expired: true }, c)).data;
    expect(d.offers.length).toBeGreaterThan(0);
    expect(d.offers.every((o: AnyData) => o.status === "expired")).toBe(true);
    const s = okRes(await call(tools, "search_products", { query: "skuta", limit: 20 }, c)).data;
    expect(s.results.every((r: AnyData) => r.offer.status === "current")).toBe(true);
    expect(s.results.some((r: AnyData) => r.product_id === OLD_SKUTA)).toBe(false);
    const sx = okRes(await call(tools, "search_products", { query: "nepasirana skuta", include_expired: true }, c)).data;
    expect(sx.results.find((r: AnyData) => r.product_id === OLD_SKUTA)?.offer.status).toBe("expired");
  });

  it("SPAR plus offer: basket flags spar_plus_missing when ctx.spPlus is false", async () => {
    const d = okRes(await call(tools, "price_basket", { lines: [{ product_id: COLA, packs: 2 }] }, c)).data;
    expect(d.total_cents).toBe(498);
    expect(d.regular_total_cents).toBe(758);
    expect(d.savings_cents).toBe(260);
    expect(d.requires).toContainEqual(expect.objectContaining({ kind: "spar_plus", product_id: COLA, spar_plus_missing: true }));
    const withCard = okRes(await call(tools, "price_basket", { lines: [{ product_id: COLA, packs: 2 }] }, ctx("2026-10-30", { spPlus: true }))).data;
    expect(withCard.requires).toContainEqual(expect.objectContaining({ kind: "spar_plus", spar_plus_missing: false }));
    const det = okRes(await call(tools, "get_product_details", { product_id: COLA, include_expired: null }, c)).data;
    expect(det.offers[0].conditions.spar_plus_required).toBe(true);
  });

  it("missing regular price -> null regular and savings, never a partial sum", async () => {
    const view = repo.activeOffers("2026-10-30").find((v) => v.offer.regularPriceCents === null && v.offer.priceUnit === "pack" && !v.offer.availability.restricted)!;
    expect(view).toBeDefined();
    const det = okRes(await call(tools, "get_product_details", { product_id: view.product.id, include_expired: false }, c)).data;
    expect(det.offers.find((o: AnyData) => o.offer_id === view.offer.id).regular_price_cents).toBeNull();
    const b = okRes(await call(tools, "price_basket", { lines: [{ product_id: view.product.id, packs: 1 }, { product_id: COLA, packs: 1 }] }, c)).data;
    expect(b.total_cents).toBe(view.offer.priceCents + 249);
    expect(b.regular_total_cents).toBeNull();
    expect(b.savings_cents).toBeNull();
  });

  it("basket: merges repeated ids, reports unpriced lines; all unpriced -> unavailable", async () => {
    const lines = [
      { product_id: MILK, packs: 1 },
      { product_id: MILK, packs: 2 },
      { product_id: "ne-obstaja", packs: 1 },
      { product_id: OLD_SKUTA, packs: 1 },
    ];
    const d = okRes(await call(tools, "price_basket", { lines }, c)).data;
    expect(d.lines).toHaveLength(1);
    expect(d.lines[0]).toMatchObject({ product_id: MILK, packs: 3, line_cents: 357 });
    expect(d.total_cents).toBe(357);
    expect(d.unpriced).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ product_id: "ne-obstaja", reason: "not_found" }),
        expect.objectContaining({ product_id: OLD_SKUTA, reason: "no_current_offer" }),
      ]),
    );
    const e = errRes(await call(tools, "price_basket", { lines: [{ product_id: "ne-obstaja", packs: 1 }] }, c));
    expect(e.code).toBe("unavailable");
    expect(e.hint).toHaveProperty("next_catalog");
  });

  it("search results never repeat an identity key", async () => {
    for (const query of ["kostanj", "sir", "pivo"]) {
      const d = okRes(await call(tools, "search_products", { query, limit: 20 }, c)).data;
      const keys = d.results.map((r: AnyData) => r.attributes.identity_key);
      expect(new Set(keys).size, query).toBe(keys.length);
    }
  });

  it("find_alternatives cheaper than (expired) skuta returns only current, cheaper-per-unit offers", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: OLD_SKUTA, mode: "cheaper", banner: null, limit: null }, c)).data;
    expect(d.reference.product_id).toBe(OLD_SKUTA);
    for (const r of d.results) {
      expect(r.offer.status).toBe("current");
      if (r.difference) expect(r.difference.cents).toBeLessThan(0);
    }
  });

  it("compare_products picks cheapest by pack", async () => {
    const d = okRes(await call(tools, "compare_products", { product_ids: [COLA, MILK] }, c)).data;
    expect(d.products).toHaveLength(2);
    expect(d.cheapest_by_pack).toMatchObject({ product_id: MILK, cents: 119 });
  });

  it("asOf 2026-12-01: nothing active -> unavailable with hint", async () => {
    const e = errRes(await call(tools, "get_active_offers", {}, ctx("2026-12-01")));
    expect(e.code).toBe("unavailable");
    expect(e.hint).toHaveProperty("next_catalog");
    expect(errRes(await call(tools, "search_products", { query: "mleko" }, ctx("2026-12-01"))).code).toBe("unavailable");
  });
});
