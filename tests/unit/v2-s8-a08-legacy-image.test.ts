/**
 * S8 A-08: the legacy pipeline's get_product_details keeps the pinned 41f5bd0 key set (`image`, no image_quality),
 * but returns `image: null` for a needs_review / missing image, so the model never sees the URL of an unreviewed
 * crop. Reviewed images (verified_clean / acceptable_source / no quality = acceptable_source) keep their src.
 */
import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { legacySurfaceContext } from "@/lib/assistant/v2/tools/common";
import { JsonCatalogRepository } from "@/lib/catalog/repository";
import type { Catalog, Offer, Product, ProductImageQuality } from "@/lib/types";

const cat: Catalog = {
  id: "a", retailer: "spar", title: "Katalog a", issueLabel: "1/26", publishedDate: "2026-11-01", validFrom: "2026-11-01", validTo: "2026-11-10",
  validityNote: null, pageRules: [], availability: null, homeOrder: 1, sourceFile: "a.pdf", pdfUrl: "/pdf/a.pdf", pageCount: 4,
  cover: { src: "/c.webp", width: 1, height: 1 }, pages: [],
};
const product = (id: string, quality: ProductImageQuality | undefined | "none"): Product => ({
  id, identityKey: id, name: id, brand: null, line: null, descriptor: null, packSize: "1 kos", quantity: null, categories: ["razno"], aliases: [],
  ...(quality === "none" ? {} : { image: { src: `/p/${id}.webp`, width: 1, height: 1, ...(quality ? { quality } : {}) } }),
  theme: null, editorialRank: 1, isNew: false, newSource: null,
}) as Product;
const offer = (productId: string): Offer => ({
  id: `o-${productId}`, productId, catalogId: "a", priceCents: 100, priceUnit: "pack", priceKind: "catalog_price", regularPriceCents: null,
  discountPercent: null, unitPrice: null, conditions: { spPlusRequired: false, couponRequired: false, note: null },
  validity: { status: "catalog_default", from: null, to: null }, availability: { restricted: false, note: null },
  verification: { status: "verified", checkedOn: "2026-11-01" },
});

const CASES: [string, ProductImageQuality | undefined | "none", boolean][] = [
  ["clean", "verified_clean", true],
  ["source", "acceptable_source", true],
  ["unmarked", undefined, true],
  ["review", "needs_review", false],
  ["missing", "missing", false],
  ["noimage", "none", false],
];
const repo = new JsonCatalogRepository({ catalogs: [cat], products: CASES.map(([id, q]) => product(id, q)), offers: CASES.map(([id]) => offer(id)), placements: [] });
const tools = createCatalogTools(repo);
const base: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-11-05", spPlus: false, savedProductIds: [] };

async function details(id: string, c: ToolContext) {
  const r = (await tools.find((t) => t.name === "get_product_details")!.run({ product_id: id }, c)) as ToolResult<Record<string, unknown>>;
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}

describe("S8 A-08: legacy get_product_details hides unreviewed images", () => {
  it.each(CASES)("legacy %s (%s): image shown=%s, key set unchanged", async (id, _q, shown) => {
    const d = await details(id, legacySurfaceContext(base));
    expect(d.image).toBe(shown ? `/p/${id}.webp` : null);
    expect("image" in d).toBe(true);
    expect("image_quality" in d).toBe(false);
  });

  it("legacy and core agree on which images are shown; core still carries image_quality", async () => {
    for (const [id, q] of CASES) {
      const legacy = await details(id, legacySurfaceContext(base));
      const core = await details(id, base);
      expect(core.image).toBe(legacy.image);
      expect(core.image_quality).toBe(q === "none" ? null : (q ?? "acceptable_source"));
    }
  });
});
