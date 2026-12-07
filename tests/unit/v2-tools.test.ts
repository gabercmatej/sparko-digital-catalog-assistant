import { describe, expect, it } from "vitest";
import type { ToolContext, ToolErr, ToolOk, ToolResult } from "@/lib/assistant/v2/contracts";
import { CATALOG_TOOLS, createCatalogTools, getTool } from "@/lib/assistant/v2/tools";
import { spreadByCategory } from "@/lib/assistant/v2/tools/activeOffers";
import { wordHit } from "@/lib/assistant/v2/tools/ingredients";
import { countUnions, grammarWeight, registryUnionCount, s, STRICT_UNION_BUDGET, strictSchemaProblems } from "@/lib/assistant/v2/tools/schema";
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

  it("strict grammar: catalog schemas stay within the measured weight budget (API 400 'compiled grammar is too large')", () => {
    // All strict tools of a request share one compiled-grammar size limit. Base b266e90 weighed 36 and left about one
    // integer property of room next to a strict update_session (measured live); never grow past it.
    const total = CATALOG_TOOLS.reduce((a, t) => a + grammarWeight(t.inputSchema), 0);
    expect(total).toBeLessThanOrEqual(34);
    expect(grammarWeight(s.object({ a: s.int("x"), b: s.enumOf(["x", "y"], "x") }))).toBe(2);
    expect(grammarWeight(s.object({ a: s.array(s.string("x"), "x") }))).toBe(3);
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

  it("before the first catalog: unavailable with next_catalog hint, catalogMode current", async () => {
    const e = errRes(await call(tools, "get_active_offers", {}, ctx("2026-10-20")));
    expect(e.code).toBe("unavailable");
    expect((e.hint as AnyData).next_catalog.catalog_id).toBe("a");
    expect(e.catalogMode).toBe("current");
    expect(e.archive).toBeUndefined();
  });

  it("archive mode: get_active_offers lists the latest archived offers (expired) with reason, window and date facts", async () => {
    const r = okRes(await call(tools, "get_active_offers", { limit: 30 }, ctx("2026-12-01")));
    expect(r.catalogMode).toBe("archive");
    // spar: "next" supersedes "a" (starts after a ended); interspar: "b".
    expect(r.archive).toEqual({ validFrom: "2026-11-01", validTo: "2026-11-17", catalogIds: ["b", "next"] });
    expect(r.data).toMatchObject({ total: 3, reason: "no_current_catalog", next_catalog: null, scope: "latest_archive" });
    expect(r.data.results.map((x: AnyData) => x.offer.offer_id).sort()).toEqual(["o-future", "o-restr", "o-x-b"]);
    expect(r.data.results.every((x: AnyData) => x.offer.status === "expired")).toBe(true);
    expect(r.data.latest_archive).toEqual({ valid_from: "2026-11-01", valid_to: "2026-11-17", catalog_ids: ["b", "next"] });
    expect(r.facts).toContainEqual({ kind: "date", ref: "latest_archive", iso: "2026-11-17", label: "valid_to" });
    // An explicit scope "current" keeps the empty answer: nothing is valid today.
    const cur = okRes(await call(tools, "get_active_offers", { scope: "current" }, ctx("2026-12-01")));
    expect(cur.data).toMatchObject({ results: [], total: 0, reason: "no_current_catalog", scope: "current" });
    expect(cur.data.latest_archive).toEqual({ valid_from: "2026-11-01", valid_to: "2026-11-17", catalog_ids: ["b", "next"] });
    expect(cur.offerIds).toEqual([]);
  });

  it("scope latest_archive lists the archived offers marked expired (any mode)", async () => {
    const r = okRes(await call(tools, "get_active_offers", { scope: "latest_archive", limit: 30 }, ctx("2026-12-01")));
    const ids = r.data.results.map((x: AnyData) => x.offer.offer_id).sort();
    expect(ids).toEqual(["o-future", "o-restr", "o-x-b"]);
    expect(r.data.results.every((x: AnyData) => x.offer.status === "expired")).toBe(true);
    expect(r.data.reason).toBe("no_current_catalog");
    // current mode, latest archive requested: nothing expired yet -> no_archive
    const pre = okRes(await call(tools, "get_active_offers", { scope: "latest_archive" }, ctx("2026-10-20")));
    expect(pre.data).toMatchObject({ results: [], reason: "no_archive", latest_archive: null });
    // current mode with an archive: "a" and "b" ended, "next" is current
    const mid = okRes(await call(tools, "get_active_offers", { scope: "latest_archive", limit: 30 }, ctx("2026-11-12")));
    expect(mid.catalogMode).toBe("current");
    expect(mid.data.latest_archive.catalog_ids).toEqual(["a", "b"]);
    expect(mid.data.results.every((x: AnyData) => x.offer.status === "expired")).toBe(true);
  });

  it("archive mode: search, details and alternatives answer from the archive, marked expired", async () => {
    const s1 = okRes(await call(tools, "search_products", { query: "future" }, ctx("2026-12-01")));
    expect(s1.catalogMode).toBe("archive");
    expect(s1.data.results[0].offer).toMatchObject({ offer_id: "o-future", status: "expired", valid_to: "2026-11-17" });
    const d = okRes(await call(tools, "get_product_details", { product_id: "future" }, ctx("2026-12-01")));
    expect(d.data.offers.map((o: AnyData) => [o.offer_id, o.status])).toEqual([["o-future", "expired"]]);
    // "a" is superseded by "next": its offers are not part of the archive answer.
    const old = errRes(await call(tools, "get_product_details", { product_id: "page-rule" }, ctx("2026-12-01")));
    expect(old.code).toBe("unavailable");
    expect(old.catalogMode).toBe("archive");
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

  it("get_catalog_location: a historical catalog resolves but never returns a PDF link (the file is no longer served)", async () => {
    const old = catalog("old", { validFrom: "2026-09-01", validTo: "2026-09-10" });
    const repo = new JsonCatalogRepository(
      { catalogs: [catalog("a")], products: [product("x-a")], offers: [offer("o-x-a", "x-a", "a")], placements: [placement("o-x-a", "a", 1)] },
      { catalogs: [old], products: [product("saved-old")], offers: [offer("o-old", "saved-old", "old")], placements: [placement("o-old", "old", 2)] },
    );
    const t = createCatalogTools(repo);
    const loc = okRes(await call(t, "get_catalog_location", { product_id: "saved-old", offer_id: null }, ctx("2026-11-04"))).data;
    expect(loc).toMatchObject({ offer_id: "o-old", status: "expired", catalog: { catalog_id: "old", historical: true, pdf_url: "" } });
    const cur = okRes(await call(t, "get_catalog_location", { product_id: "x-a", offer_id: null }, ctx("2026-11-04"))).data;
    expect(cur.catalog).toMatchObject({ historical: false, pdf_url: "/pdf/a.pdf" });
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
    // Strict form: one diet or "none", exclude_terms as a comma-separated string ("" = none); arrays stay accepted.
    const d = okRes(await call(tools, "search_products", { query: "mleko", diet: "none", exclude_terms: "" }, c)).data;
    expect(d.total).toBe(b.total);
    expect(d.applied_filters.diet).toEqual([]);
    const e1 = okRes(await call(tools, "search_products", { query: "mleko", exclude_terms: "čokoladno, kozje" }, c)).data;
    const e2 = okRes(await call(tools, "search_products", { query: "mleko", exclude_terms: ["čokoladno", "kozje"] }, c)).data;
    expect(e1.applied_filters.exclude_terms).toEqual(["čokoladno", "kozje"]);
    expect(e1.total).toBe(e2.total);
    const v1 = okRes(await call(tools, "search_products", { query: "mleko", diet: "lactose_free" }, c)).data;
    const v2 = okRes(await call(tools, "search_products", { query: "mleko", diet: ["lactose_free"] }, c)).data;
    expect(v1.applied_filters.diet.map((x: AnyData) => x.diet)).toEqual(["lactose_free"]);
    expect(v1.total).toBe(v2.total);
    expect(errRes(await call(tools, "search_products", { query: "mleko", exclude_terms: "a,b,c,d,e,f,g,h,i,j,k" }, c)).code).toBe("invalid_input");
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

  it("asOf 2026-12-03 (after every catalog): archive mode over the latest edition per store format", async () => {
    const r = okRes(await call(tools, "get_active_offers", {}, ctx("2026-12-03")));
    expect(r.catalogMode).toBe("archive");
    expect(r.archive).toEqual({
      validFrom: "2026-10-21",
      validTo: "2026-11-10",
      catalogIds: ["despar-koper-1626", "interspar-1526", "mega-spar-0826", "spar-4426", "spar-online-4426"],
    });
    expect(r.data).toMatchObject({ reason: "no_current_catalog", scope: "latest_archive" });
    expect(r.data.results.length).toBeGreaterThan(0);
    expect(r.data.results.every((x: AnyData) => x.offer.status === "expired" && r.archive!.catalogIds.includes(x.offer.catalog_id))).toBe(true);
    const m = okRes(await call(tools, "search_products", { query: "mleko" }, ctx("2026-12-03")));
    expect(m.catalogMode).toBe("archive");
    expect(m.data.results.length).toBeGreaterThan(0);
    expect(m.data.results.every((x: AnyData) => x.offer.status === "expired" && r.archive!.catalogIds.includes(x.offer.catalog_id))).toBe(true);
    const a = okRes(await call(tools, "get_active_offers", { scope: "latest_archive", sort: "discount", limit: 30 }, ctx("2026-12-03")));
    expect(a.data.total).toBeGreaterThan(100);
    // Unfiltered discount lists are spread across categories: rank 1 is still the top discount, every row is marked archived.
    const pct = a.data.results.map((x: AnyData) => x.offer.discount_percent ?? -1);
    expect(a.data.spread).toBe(true);
    expect(pct[0]).toBe(Math.max(...pct));
    expect(a.data.results.every((x: AnyData) => x.archived === true && x.offer.status === "expired")).toBe(true);
    expect(a.data.results.map((x: AnyData) => x.rank)).toEqual(a.data.results.map((_: AnyData, i: number) => i + 1));
  });

  it("asOf 2026-10-30: current mode, ranked discount list with savings facts", async () => {
    const r = okRes(await call(tools, "get_active_offers", { sort: "discount", limit: 10 }, ctx("2026-10-30")));
    expect(r.catalogMode).toBe("current");
    expect(r.archive).toBeUndefined();
    expect(r.data.reason).toBeNull();
    const pct = r.data.results.map((x: AnyData) => x.offer.discount_percent ?? -1);
    expect(r.data.spread).toBe(true);
    expect(pct[0]).toBe(Math.max(...pct));
    expect(r.data.results.some((x: AnyData) => x.archived)).toBe(false);
    // With a category the list is the plain discount order.
    const cat = okRes(await call(tools, "get_active_offers", { category: "sir", sort: "discount", limit: 10 }, ctx("2026-10-30")));
    const cp = cat.data.results.map((x: AnyData) => x.offer.discount_percent ?? -1);
    expect(cat.data.spread).toBeUndefined();
    expect(cp).toEqual([...cp].sort((x: number, y: number) => y - x));
    for (const x of r.data.results) {
      if (x.savings_cents !== null) expect(r.facts).toContainEqual({ kind: "total", ref: `savings:${x.offer.offer_id}`, cents: x.savings_cents, label: "savings" });
    }
    const again = okRes(await call(tools, "get_active_offers", { sort: "discount", limit: 10 }, ctx("2026-10-30")));
    expect(again.data.results.map((x: AnyData) => x.offer.offer_id)).toEqual(r.data.results.map((x: AnyData) => x.offer.offer_id));
  });
});

describe("V2 tools: search_products ranking upgrades (asOf 2026-10-30)", () => {
  const tools = createCatalogTools(getCatalogRepository());
  const c = ctx("2026-10-30");
  const search = async (raw: object) => okRes(await call(tools, "search_products", raw, c)).data;

  it("each result reports variant_match and missing_attributes", async () => {
    const d = await search({ query: "mleko 3,5 % 1 l", include_expired: true, limit: 10 });
    expect(d.results[0].match.variant_match).toBe("exact");
    expect(d.results[0].match.missing_attributes).toEqual([]);
    for (const r of d.results) {
      expect(["exact", "partial", "none"]).toContain(r.match.variant_match);
      if (r.match.variant_match !== "exact") expect(r.match.missing_attributes.length).toBeGreaterThan(0);
    }
  });

  it("sort price / unit_price / discount are deterministic and ordered (unknown last)", async () => {
    for (const sort of ["price", "unit_price", "discount"] as const) {
      const a = await search({ query: "čokolada", sort, limit: 10, include_expired: true });
      const b = await search({ query: "čokolada", sort, limit: 10, include_expired: true });
      expect(a.sort).toBe(sort);
      expect(a.results.map((r: AnyData) => r.offer.offer_id)).toEqual(b.results.map((r: AnyData) => r.offer.offer_id));
    }
    const p = (await search({ query: "čokolada", sort: "price", limit: 10, include_expired: true })).results.map((r: AnyData) => r.offer.price_cents);
    expect(p).toEqual([...p].sort((x: number, y: number) => x - y));
    const d = (await search({ query: "čokolada", sort: "discount", limit: 10, include_expired: true })).results.map((r: AnyData) => r.offer.discount_percent ?? -1);
    expect(d).toEqual([...d].sort((x: number, y: number) => y - x));
  });

  it("a price in the query that removes every match reports over_budget with the real price, never no_match", async () => {
    const r = okRes(await call(tools, "search_products", { query: "tuborg 6x 1 €" }, c));
    const d = r.data;
    expect(d.applied_filters.max_price_cents).toBe(100);
    expect(d.results).toEqual([]);
    expect(d.over_budget.length).toBeGreaterThan(0);
    expect(d.over_budget[0].product_id).toMatch(/tuborg/);
    expect(d.over_budget[0].offer.price_cents).toBeGreaterThan(100);
    expect(d.dropped_terms.find((t: AnyData) => t.term === "tuborg")?.reason).toBe("over_budget");
    // The over-budget offer is a cited source: its price fact and offer id are in the result.
    expect(r.offerIds).toContain(d.over_budget[0].offer.offer_id);
    expect(r.facts.some((f) => f.kind === "price" && "cents" in f && f.cents === d.over_budget[0].offer.price_cents)).toBe(true);
    // A word that matches nothing stays no_match and gets no over_budget list.
    const none = (await search({ query: "xyzzyq 1 €" })) as AnyData;
    expect(none.over_budget).toBeUndefined();
    // Without a price limit the same product is a normal result.
    expect((await search({ query: "tuborg" })).results[0].product_id).toMatch(/tuborg/);
  });

  it("sort defaults to relevance (null and missing accepted)", async () => {
    expect((await search({ query: "skuta" })).sort).toBe("relevance");
    expect((await search({ query: "skuta", sort: null })).sort).toBe("relevance");
  });

  it("umbrella queries are diversified (sadje: one product per kind first); a product kind (mleko) is not", async () => {
    const fruit = await search({ query: "sadje", limit: 6, include_expired: true });
    expect(fruit.diversified).toBe(true);
    const kinds = fruit.results.map((r: AnyData) => r.name.toLowerCase().split(/\s+/)[0]);
    expect(new Set(kinds).size).toBe(kinds.length);
    expect((await search({ query: "mleko", include_expired: true })).diversified).toBe(false);
  });
});

describe("V2 tools: alternatives modes, difference facts, basket budget (asOf 2026-10-30)", () => {
  const tools = createCatalogTools(getCatalogRepository());
  const c = ctx("2026-10-30");
  const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
  const COLA = "coca-cola-original-2x15l-4426";
  const TORTA = "cokoladna-torta-slascice-spar-900g-4426";

  it("find_alternatives larger / smaller: same kind, ratio on the right side of 1, closest pack first", async () => {
    const big = okRes(await call(tools, "find_alternatives", { product_id: TORTA, mode: "larger", banner: null, limit: 5 }, c)).data;
    const small = okRes(await call(tools, "find_alternatives", { product_id: TORTA, mode: "smaller", banner: null, limit: 5 }, c)).data;
    expect(big.results.length).toBeGreaterThan(0);
    expect(small.results.length).toBeGreaterThan(0);
    for (const r of big.results) expect(r.size_ratio).toBeGreaterThan(1);
    for (const r of small.results) expect(r.size_ratio).toBeLessThan(1);
    for (const r of [...big.results, ...small.results]) {
      expect(r.similarity.same_kind).toBe(true);
      expect(r.differences).toContainEqual(expect.objectContaining({ attribute: "pack_total", reference: "900 g" }));
    }
    const kinds = big.results.map((r: AnyData) => r.size_ratio);
    expect(kinds[0]).toBeLessThanOrEqual(kinds[kinds.length - 1]);
  });

  it("find_alternatives cheaper: strict variants never cross (no alcohol-free / radler for a lager), other kinds need a shared word", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: "heineken-svetlo-pivo-05l-4426", mode: "cheaper", banner: null, limit: 10 }, c)).data;
    expect(d.results.length).toBeGreaterThan(0);
    for (const r of d.results) {
      expect(r.relaxed).toBeUndefined();
      expect(r.differences.some((x: AnyData) => x.attribute === "variants" && /brezalkohol|zero/.test(String(x.candidate)))).toBe(false);
      expect(r.differences.some((x: AnyData) => x.attribute === "kind")).toBe(false);
    }
  });

  it("find_alternatives cheaper: no same-form cheaper → other forms, labelled relaxed with a form difference, same measure first", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: "segafredo-kava-v-zrnu-1kg-4426", mode: "cheaper", banner: null, limit: 5 }, c)).data;
    expect(d.results.length).toBeGreaterThan(0);
    for (const r of d.results) {
      expect(r.relaxed).toContain("form");
      expect(r.differences).toContainEqual(expect.objectContaining({ attribute: "form", reference: "zrna" }));
      expect(r.difference.cents).toBeLessThan(0);
      if (r.relaxed.includes("basis")) expect(r.difference.per).toBe("pack");
    }
    expect(d.results[0].differences.find((x: AnyData) => x.attribute === "form").candidate).not.toBe("ml");
  });

  it("search sort=unit_price: one basis group at a time, cheapest first, skipped rows counted and last", async () => {
    const d = okRes(await call(tools, "search_products", { query: "jogurt", sort: "unit_price", limit: 20 }, c)).data;
    expect(d.unit_sort.groups.length).toBeGreaterThan(0);
    const units = d.results.map((r: AnyData) => r.offer.unit_price ?? r.offer.derived_unit_price ?? null);
    let lastPer: string | null = null;
    let lastCents = -1;
    const seenPer = new Set<string>();
    let sawNull = false;
    for (const u of units) {
      if (!u) { sawNull = true; continue; }
      expect(sawNull).toBe(false);
      if (u.per !== lastPer) { expect(seenPer.has(u.per)).toBe(false); seenPer.add(u.per); lastPer = u.per; lastCents = -1; }
      expect(u.cents).toBeGreaterThanOrEqual(lastCents);
      lastCents = u.cents;
    }
    expect(units.filter((u: AnyData) => !u).length).toBeLessThanOrEqual(d.unit_sort.skipped);
  });

  it("find_alternatives smaller for milk never offers cream (other kind)", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: MILK, mode: "smaller", banner: null, limit: 10 }, c)).data;
    for (const r of d.results) expect(r.differences.some((x: AnyData) => x.attribute === "kind")).toBe(false);
  });

  it("find_alternatives same_line keeps the brand; reference carries facts", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: TORTA, mode: "same_line", banner: null, limit: 10 }, c)).data;
    expect(d.reference.facts.brand).toBeTruthy();
    expect(d.results.length).toBeGreaterThan(0);
    for (const r of d.results) expect(r.differences.some((x: AnyData) => x.attribute === "brand")).toBe(false);
  });

  it("find_alternatives diet mode: every result meets the diet, basis names it", async () => {
    const d = okRes(await call(tools, "find_alternatives", { product_id: MILK, mode: "lactose_free", banner: null, limit: 10 }, c)).data;
    expect(d.basis).toMatch(/lakto|lactose/i);
    for (const r of d.results) expect(r.differences.find((x: AnyData) => x.attribute === "diet")?.candidate ?? "").toMatch(/lactose|laktoz/);
  });

  it("find_alternatives is deterministic", async () => {
    const a = okRes(await call(tools, "find_alternatives", { product_id: MILK, mode: "similar", banner: null, limit: 10 }, c)).data;
    const b = okRes(await call(tools, "find_alternatives", { product_id: MILK, mode: "similar", banner: null, limit: 10 }, c)).data;
    expect(a.results.map((r: AnyData) => r.product_id)).toEqual(b.results.map((r: AnyData) => r.product_id));
  });

  it("compare_products: per-product facts and differences vs the first product", async () => {
    const d = okRes(await call(tools, "compare_products", { product_ids: [MILK, COLA] }, c)).data;
    expect(d.products[0].differences_vs_first).toEqual([]);
    expect(d.products[0].facts).toMatchObject({ kind: "mleko", fat_percent: 3.5, pack_total: { amount: 1000, unit: "ml" } });
    const diff = d.products[1].differences_vs_first.map((x: AnyData) => x.attribute);
    expect(diff).toEqual(expect.arrayContaining(["kind", "brand", "pack_total"]));
  });

  it("price_basket budget and servings: integer cents, half-up per serving, ledger facts", async () => {
    const r = okRes(await call(tools, "price_basket", { lines: [{ product_id: MILK, packs: 3 }, { product_id: "ne-obstaja", packs: 1 }], budget_cents: 300, servings: 7 }, c));
    expect(r.data.total_cents).toBe(357);
    expect(r.data.budget).toEqual({ budget_cents: 300, within: false, over_budget: true, over_by_cents: 57, remaining_cents: 0 });
    expect(r.data.servings).toEqual({ servings: 7, per_serving_cents: 51, rounding: "half_up_to_cent" });
    expect(r.data.partial).toBe(true);
    expect(r.facts).toContainEqual({ kind: "total", ref: "basket", cents: 300, label: "budget" });
    expect(r.facts).toContainEqual({ kind: "total", ref: "basket_budget", cents: 57, label: "difference" });
    expect(r.facts).toContainEqual({ kind: "total", ref: "basket_per_serving", cents: 51, label: "total" });
    const within = okRes(await call(tools, "price_basket", { lines: [{ product_id: MILK, packs: 1 }], budget_cents: 500, servings: 0 }, c)).data;
    expect(within.budget).toEqual({ budget_cents: 500, within: true, over_budget: false, over_by_cents: 0, remaining_cents: 381 });
    expect(within.servings).toBeNull();
    expect(within.partial).toBe(false);
    const none = okRes(await call(tools, "price_basket", { lines: [{ product_id: MILK, packs: 1 }], budget_cents: null }, c)).data;
    expect(none.budget).toBeNull();
    errRes(await call(tools, "price_basket", { lines: [{ product_id: MILK, packs: 1 }], servings: -1 }, c));
  });
});

describe("V2 tools: item 6 (spread, upcoming fallback)", () => {
  it("spreadByCategory caps a category at 2 per block of 10, keeps order within a category and drops nothing", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const v = (id: string, cat: string) => ({ product: { id: `zz-${id}`, categories: [cat] } }) as any;
    const input = [v("a1", "a"), v("a2", "a"), v("a3", "a"), v("a4", "a"), ...Array.from({ length: 10 }, (_, i) => v(`b${i}`, `c${i}`))];
    const out = spreadByCategory(input);
    const ids = out.map((x: AnyData) => x.product.id);
    expect(ids.length).toBe(input.length);
    expect(new Set(ids).size).toBe(input.length);
    expect(ids.slice(0, 10).filter((id: string) => id.startsWith("zz-a")).length).toBe(2);
    expect(ids.filter((id: string) => id.startsWith("zz-a"))).toEqual(["zz-a1", "zz-a2", "zz-a3", "zz-a4"]);
    expect(ids[0]).toBe("zz-a1");
    // a single category cannot be spread: plain order
    const one = [v("x1", "x"), v("x2", "x"), v("x3", "x")];
    expect(spreadByCategory(one).map((x: AnyData) => x.product.id)).toEqual(["zz-x1", "zz-x2", "zz-x3"]);
  });

  it("search include_upcoming: only a coming offer exists -> upcoming rows with reason only_upcoming; default stays unavailable", async () => {
    const tools = createCatalogTools(fixture());
    const def = errRes(await call(tools, "search_products", { query: "future" }, ctx("2026-11-04")));
    expect(def.code).toBe("unavailable");
    const up = okRes(await call(tools, "search_products", { query: "future", include_upcoming: true }, ctx("2026-11-04")));
    expect(up.data.reason).toBe("only_upcoming");
    expect(up.data.results[0].offer).toMatchObject({ offer_id: "o-future", status: "upcoming" });
    expect(up.data.next_catalog).toBeTruthy();
    // a current match never triggers the fallback
    const cur = okRes(await call(tools, "search_products", { query: "page-rule", include_upcoming: true }, ctx("2026-11-04")));
    expect(cur.data.reason).toBeUndefined();
  });
});

describe("V2 tools: item 7 (ingredient baskets)", () => {
  const tools = createCatalogTools(getCatalogRepository());
  const c7 = ctx("2026-10-29");

  it("wordHit: same stem exact, derivation derived, a shared short prefix is no match", () => {
    expect(wordHit("jajca", "jajce")).toBe("exact");
    expect(wordHit("riz", "rizota")).toBe("derived");
    expect(wordHit("piscanec", "piscancji")).toBe("derived");
    expect(wordHit("tortilje", "torte")).toBeNull();
    expect(wordHit("korenje", "solata")).toBeNull();
  });

  it("ingredient lines resolve only to products that ARE the ingredient; the rest is missing, never substituted", async () => {
    const r = okRes(await call(tools, "price_basket", { lines: [{ product_id: "mleto meso", packs: 1 }, { product_id: "riž", packs: 2 }, { product_id: "tortilje", packs: 1 }, { product_id: "čebula", packs: 1 }] }, c7));
    const d = r.data;
    const meat = d.lines.find((l: AnyData) => l.resolved_from === "mleto meso");
    expect(meat.name).toMatch(/^Mleto/);
    expect(meat.match).toBe("exact");
    const rice = d.lines.find((l: AnyData) => l.resolved_from === "riž");
    expect(rice.name).toMatch(/^Riž /);
    expect(rice.packs).toBe(2);
    expect(rice.other_matches.length).toBeGreaterThan(0);
    expect(rice.other_matches.every((o: AnyData) => typeof o.product_id === "string" && o.product_id !== rice.product_id)).toBe(true);
    expect(d.lines.some((l: AnyData) => l.resolved_from === "tortilje" || l.resolved_from === "čebula")).toBe(false);
    expect(d.missing).toEqual(expect.arrayContaining([
      { query: "tortilje", packs: 1, reason: "no_match" },
      { query: "čebula", packs: 1, reason: "no_current_offer" },
    ]));
    expect(d.unpriced).toEqual(expect.arrayContaining([
      expect.objectContaining({ product_id: "tortilje", reason: "not_found" }),
      expect.objectContaining({ product_id: "čebula", reason: "no_current_offer" }),
    ]));
    expect(d.partial).toBe(true);
    expect(d.cheaper_swaps).toEqual([]);
    expect(d.total_cents).toBe(d.lines.reduce((a: number, l: AnyData) => a + l.line_cents, 0));
  });

  it("over budget: cheaper_swaps are cheaper current same-ingredient products, biggest saving first, backed by facts", async () => {
    const r = okRes(await call(tools, "price_basket", { lines: [{ product_id: "sir", packs: 1 }, { product_id: "olje", packs: 1 }, { product_id: "mleko", packs: 1 }], budget_cents: 1 }, c7));
    const d = r.data;
    expect(d.budget.over_budget).toBe(true);
    expect(d.budget.within).toBe(false);
    for (const s of d.cheaper_swaps) {
      const line = d.lines.find((l: AnyData) => l.resolved_from === s.query);
      expect(line.product_id).toBe(s.from_product_id);
      expect(line.other_matches.map((o: AnyData) => o.product_id)).toContain(s.product_id);
      expect(s.line_cents).toBeLessThan(line.line_cents);
      expect(s.saves_cents).toBe(line.line_cents - s.line_cents);
      expect(r.facts).toContainEqual({ kind: "total", ref: s.product_id, cents: s.saves_cents, label: "savings" });
      expect(r.productIds).toContain(s.product_id);
    }
    const saves = d.cheaper_swaps.map((s: AnyData) => s.saves_cents);
    expect(saves).toEqual([...saves].sort((a, b) => b - a));
    const within = okRes(await call(tools, "price_basket", { lines: [{ product_id: "sir", packs: 1 }], budget_cents: 1_000_000 }, c7)).data;
    expect(within.budget.over_budget).toBe(false);
    expect(within.cheaper_swaps).toEqual([]);
  });
});
