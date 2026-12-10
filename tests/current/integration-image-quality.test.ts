/** Integration (C1 / A-08): image.quality reaches the card projection and get_product_details; unreviewed crops lose their src. */
import { afterAll, describe, expect, it } from "vitest";
import { data, getCatalog, getPlacements, getProduct, historical } from "@/lib/catalog";
import { toProductCards } from "@/lib/catalog/projection";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { legacySurfaceContext } from "@/lib/assistant/v2/tools/common";
import type { ToolContext } from "@/lib/assistant/v2/contracts";

const hist = new Set(historical.catalogs.map((c) => c.id));
const lookup = { product: getProduct, catalog: getCatalog, placements: getPlacements, isHistorical: (id: string) => hist.has(id) };
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-12-07", spPlus: false, savedProductIds: [] };

describe("image quality in data paths", () => {
  // Since the S8 image hotfix (D21) the live data has no needs_review product left, so one real product with an offer
  // is marked needs_review in memory for this file only (restored afterwards); every assertion below is unchanged.
  const forced = data.products.find((p) => p.image.quality === "acceptable_source" && p.image.src && data.offers.some((o) => o.productId === p.id))!;
  const forcedImage = forced.image;
  if (!data.products.some((p) => p.image.quality === "needs_review")) forced.image = { ...forcedImage, quality: "needs_review" };
  afterAll(() => {
    forced.image = forcedImage;
  });
  const { cards } = toProductCards(data.offers, lookup, { today: "2026-12-07" });

  it("projection carries quality and drops src for needs_review / missing", () => {
    for (const c of cards) {
      const p = getProduct(c.productId)!;
      expect(c.image?.quality).toBe(p.image.quality ?? "acceptable_source");
      const shown = c.image!.quality === "verified_clean" || c.image!.quality === "acceptable_source";
      expect(c.image!.src).toBe(shown ? p.image.src : null);
    }
    expect(cards.some((c) => c.image?.quality === "needs_review" && c.image.src === null)).toBe(true);
  });

  it("get_product_details (core) reports image_quality and hides unreviewed src", async () => {
    const tool = createCatalogTools().find((t) => t.name === "get_product_details")!;
    const pick = (q: string) => data.products.find((p) => p.image.quality === q && data.offers.some((o) => o.productId === p.id))!;
    for (const q of ["needs_review", "verified_clean"]) {
      const p = pick(q);
      const r = (await tool.run({ product_id: p.id, include_expired: true }, ctx)) as { ok: boolean; data: { image: string | null; image_quality: string } };
      expect(r.ok).toBe(true);
      expect(r.data.image_quality).toBe(q);
      expect(r.data.image).toBe(q === "needs_review" ? null : p.image.src);
    }
  });

  // S8 A-08 (coordinator spec change): the legacy surface now sends image null for needs_review, as the core surface
  // does; key set and key order stay the pinned 41f5bd0 shape.
  it("get_product_details on the legacy surface keeps the pinned 41f5bd0 key shape (no image_quality; image null for needs_review)", async () => {
    const tool = createCatalogTools().find((t) => t.name === "get_product_details")!;
    const pick = (q: string) => data.products.find((p) => p.image.quality === q && data.offers.some((o) => o.productId === p.id))!;
    for (const q of ["needs_review", "verified_clean"]) {
      const p = pick(q);
      const r = (await tool.run({ product_id: p.id, include_expired: true }, legacySurfaceContext(ctx))) as { ok: boolean; data: Record<string, unknown> };
      expect(r.ok).toBe(true);
      expect(r.data.image).toBe(q === "needs_review" ? null : p.image.src);
      expect("image_quality" in r.data).toBe(false);
      const keys = Object.keys(r.data);
      expect(keys.indexOf("image")).toBe(keys.indexOf("is_new") - 1);
    }
  });
});
