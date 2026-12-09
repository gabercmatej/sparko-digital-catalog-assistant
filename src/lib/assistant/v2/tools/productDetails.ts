import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { chatArchiveIds } from "../retention";
import { recentFirst, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { defineTool, err, isLegacySurface, offerDto, offerFacts, ok, previousOfferHint, productDto, upcomingHint, type OfferDto, type ProductDto } from "./common";
import { s } from "./schema";
import type { Product, ProductImageQuality } from "@/lib/types";

const zod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  include_expired: z.boolean().nullish().transform((v) => v ?? false),
});

const inputSchema = s.object({
  product_id: s.string("Catalog product id from a previous tool result."),
  include_expired: s.bool("True to also list expired offers (marked status=expired). Normally false."),
});

/**
 * Core pipeline: image_quality, and no src for needs_review / missing. The legacy pipeline's tool output is the pinned
 * 41f5bd0 contract (R6-02), so it keeps the key set `image: src | null` and no image_quality key; S8 A-08: it too
 * returns `image: null` for a needs_review / missing image, so the model never sees the URL of an unreviewed crop.
 */
function imageFields(image: Product["image"] | undefined, legacy: boolean): Pick<ProductDetailsData, "image" | "image_quality"> {
  const quality = image ? (image.quality ?? "acceptable_source") : null;
  const shown = image && (quality === "verified_clean" || quality === "acceptable_source") ? image.src : null;
  if (legacy) return { image: shown };
  if (!image) return { image: null, image_quality: null };
  return { image: shown, image_quality: quality };
}

export type ProductDetailsData = ProductDto & {
  /** Image path, or null when there is none or (core pipeline only) its state is needs_review / missing. */
  image: string | null;
  /** Core pipeline only; absent on the legacy surface. */
  image_quality?: ProductImageQuality | null;
  is_new: boolean;
  /** Current offers first, then upcoming, then expired (most recent first). Expired ones appear in archive mode (offers of the latest expired catalogs) or with include_expired; always marked status expired. */
  offers: OfferDto[];
  /** Same product (identityKey) in other catalogs (current offers; archive mode: offers of the latest expired catalogs). */
  same_product_in: { product_id: string; catalog_offer_ids: string[] }[];
};

const STATUS_ORDER = { current: 0, upcoming: 1, expired: 2 } as const;

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const product = await repo.getProduct(input.product_id);
  if (!product) return err(ctx, "not_found", `Unknown product_id "${input.product_id}".`);
  const all = await repo.getOffersForProduct(product.id, ctx.asOf);
  // Archive mode (nothing valid today): the product's offers of the latest expired catalogs count as its offers,
  // marked status "expired". Otherwise expired offers only with include_expired.
  const archived = new Set(await chatArchiveIds(repo, ctx.asOf));
  const shown = (v: OfferView) => v.status !== "expired" || input.include_expired || archived.has(v.catalog.id);
  const order = (a: OfferView, b: OfferView) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (a.status === "expired" ? recentFirst(a, b) : 0);
  const views = all.filter(shown).sort(order);
  if (!views.some((v) => v.status === "current" || (v.status === "expired" && archived.has(v.catalog.id))) && !input.include_expired) {
    const upcoming = views.filter((v) => v.status === "upcoming");
    const hint = { ...(await upcomingHint(repo, ctx.asOf)), scope: "product" as const, previous_offer: await previousOfferHint(repo, product.id, product.name, ctx.asOf), upcoming_offer_ids: upcoming.map((v) => v.offer.id) };
    return err(ctx, "unavailable", `"${product.name}" has no offer valid on ${ctx.asOf}.`, hint);
  }
  const offers: OfferDto[] = [];
  const facts: LedgerFact[] = [];
  for (const v of views) {
    const dto = await offerDto(repo, v);
    offers.push(dto);
    facts.push(...offerFacts(v, dto));
  }
  const group = (await repo.identityGroup(product.identityKey)).filter((p) => p.id !== product.id);
  const same: ProductDetailsData["same_product_in"] = [];
  for (const p of group) {
    const pv = (await repo.getOffersForProduct(p.id, ctx.asOf)).filter((v) => v.status === "current" || (v.status === "expired" && archived.has(v.catalog.id)));
    if (pv.length) same.push({ product_id: p.id, catalog_offer_ids: pv.map((v) => v.offer.id) });
  }
  const data: ProductDetailsData = { ...productDto(product), ...imageFields(product.image, isLegacySurface(ctx)), is_new: product.isNew, offers, same_product_in: same };
  return ok(
    ctx,
    views.map((v) => v.catalog.id),
    data,
    facts,
    [product.id],
    views.map((v) => v.offer.id),
  );
}

export const productDetailsSpec = {
  name: "get_product_details" as const,
  description:
    "Full details of one catalog product: attributes, its current and upcoming offers (price, regular price, unit price, conditions, validity, page) and the same product in other catalogs. Errors: not_found for an unknown id, unavailable when no offer is valid on the current date (hint: next catalog). When no catalog is valid today (catalogMode archive) the offers of the latest expired catalogs are returned with status expired — say they have ended.",
  inputSchema,
  zod,
  run,
};

export const createProductDetails = (repo?: CatalogRepository) => defineTool(productDetailsSpec, repo);
