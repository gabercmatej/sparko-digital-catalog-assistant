import { describe, expect, it } from "vitest";
import { dedupeByIdentity, getCatalogRepository, isIsoDate, JsonCatalogRepository, windowStatus } from "@/lib/catalog/repository";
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

describe("V2 repository: validity", () => {
  it("window ends inclusive: valid_to day is current, next day expired", () => {
    const w = { from: "2026-11-01", to: "2026-11-10" };
    expect(windowStatus(w, "2026-10-31")).toBe("upcoming");
    expect(windowStatus(w, "2026-11-01")).toBe("current");
    expect(windowStatus(w, "2026-11-10")).toBe("current");
    expect(windowStatus(w, "2026-11-11")).toBe("expired");
  });

  it("rejects non-ISO asOf instead of clamping", () => {
    expect(isIsoDate("2026-02-30")).toBe(false);
    expect(isIsoDate("2026-11-30")).toBe(true);
    expect(() => windowStatus({ from: "2026-11-01", to: "2026-11-10" }, "30.11.2026")).toThrow(RangeError);
    expect(() => fixture().activeOffers("")).toThrow(RangeError);
  });

  it("offer window: own dates, else page rule, else catalog validity", () => {
    const repo = fixture();
    expect(repo.offerWindow("o-own")).toEqual({ from: "2026-11-03", to: "2026-11-05" });
    expect(repo.offerWindow("o-rule")).toEqual({ from: "2026-11-01", to: "2026-11-20" });
    expect(repo.offerWindow("o-x-a")).toEqual({ from: "2026-11-01", to: "2026-11-10" });
  });

  it("activeOffers covers only offers current on asOf", () => {
    const repo = fixture();
    const ids = (asOf: string) => repo.activeOffers(asOf).map((v) => v.offer.id).sort();
    expect(ids("2026-11-10")).toEqual(["o-restr", "o-rule", "o-x-a", "o-x-b"]);
    expect(ids("2026-11-11")).toEqual(["o-future", "o-rule"]);
    expect(ids("2026-11-21")).toEqual([]);
    expect(repo.activeOffers("2026-11-04").every((v) => v.status === "current")).toBe(true);
  });

  it("filters: banner, category, catalogId, includeRestricted", () => {
    const repo = fixture();
    expect(repo.activeOffers("2026-11-04", { banner: "interspar" }).map((v) => v.offer.id).sort()).toEqual(["o-restr", "o-x-b"]);
    expect(repo.activeOffers("2026-11-04", { category: "sir" }).map((v) => v.offer.id).sort()).toEqual(["o-x-a", "o-x-b"]);
    expect(repo.activeOffers("2026-11-04", { catalogId: "b", includeRestricted: false }).map((v) => v.offer.id)).toEqual(["o-x-b"]);
  });

  it("getOffersForProduct marks status; placements sorted by page; next publication", () => {
    const repo = fixture();
    expect(repo.getOffersForProduct("future", "2026-11-04")[0].status).toBe("upcoming");
    expect(repo.getOffersForProduct("own-dates", "2026-11-06")[0].status).toBe("expired");
    expect(repo.getPlacements("o-x-a").map((p) => p.pdfPageNumber)).toEqual([1, 2]);
    expect(repo.nextUpcomingPublication("2026-11-04")?.id).toBe("next");
    expect(repo.nextUpcomingPublication("2026-11-11")).toBeNull();
  });

  it("dedupe by identityKey prefers current, unrestricted, cheaper", () => {
    const repo = fixture();
    const d = dedupeByIdentity(repo.activeOffers("2026-11-04"));
    expect(d.filter((v) => v.product.identityKey === "x").map((v) => v.offer.id)).toEqual(["o-x-b"]);
    expect(repo.identityGroup("x").map((p) => p.id)).toEqual(["x-a", "x-b"]);
  });
});

describe("V2 repository: real catalog data", () => {
  const repo = getCatalogRepository();

  it("has active offers on 2026-10-30, only rosmarino on 2026-11-30, none on 2026-12-01", () => {
    expect(repo.activeOffers("2026-10-30").length).toBeGreaterThan(100);
    const nov30 = repo.activeOffers("2026-11-30");
    expect(nov30.length).toBeGreaterThan(0);
    expect(nov30.every((v) => v.product.id.startsWith("rosmarino"))).toBe(true);
    expect(repo.activeOffers("2026-12-01")).toEqual([]);
  });

  it("expired offer is never current", () => {
    const skuta = repo.getOffersForProduct("nepasirana-skuta-500g-4326", "2026-10-30");
    expect(skuta.length).toBeGreaterThan(0);
    expect(skuta.every((v) => v.status === "expired")).toBe(true);
    expect(repo.activeOffers("2026-10-30").some((v) => v.product.id === "nepasirana-skuta-500g-4326")).toBe(false);
  });

  it("categories and identity groups", () => {
    const cats = repo.categories();
    expect(cats.get("sir")).toBe(18);
    expect(cats.get("pivo")).toBe(11);
    expect(cats.get("sadje")).toBe(20);
    expect(repo.identityGroup("x--kostanj-1kg--1-kg").length).toBeGreaterThan(1);
    expect(repo.listPublications()).toHaveLength(6);
  });
});
