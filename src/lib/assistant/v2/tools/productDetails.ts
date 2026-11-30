import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository } from "@/lib/catalog/repository";
import { defineTool, err, offerDto, offerFacts, ok, productDto, upcomingHint, type OfferDto, type ProductDto } from "./common";
import { s } from "./schema";

const zod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  include_expired: z.boolean().nullish().transform((v) => v ?? false),
});

const inputSchema = s.object({
  product_id: s.string("Catalog product id from a previous tool result."),
  include_expired: s.bool("True to also list expired offers (marked status=expired). Normally false."),
});

export type ProductDetailsData = ProductDto & {
  image: string | null;
  is_new: boolean;
  /** Current offers first, then upcoming; expired only with include_expired. */
  offers: OfferDto[];
  /** Same product (identityKey) in other catalogs. */
  same_product_in: { product_id: string; catalog_offer_ids: string[] }[];
};

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const product = await repo.getProduct(input.product_id);
  if (!product) return err(ctx, "not_found", `Unknown product_id "${input.product_id}".`);
  const views = (await repo.getOffersForProduct(product.id, ctx.asOf)).filter((v) => v.status !== "expired" || input.include_expired);
  if (!views.some((v) => v.status === "current") && !input.include_expired) {
    const upcoming = views.filter((v) => v.status === "upcoming");
    const hint = { ...(await upcomingHint(repo, ctx.asOf)), upcoming_offer_ids: upcoming.map((v) => v.offer.id) };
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
    const pv = (await repo.getOffersForProduct(p.id, ctx.asOf)).filter((v) => v.status === "current");
    if (pv.length) same.push({ product_id: p.id, catalog_offer_ids: pv.map((v) => v.offer.id) });
  }
  const data: ProductDetailsData = { ...productDto(product), image: product.image?.src ?? null, is_new: product.isNew, offers, same_product_in: same };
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
    "Full details of one catalog product: attributes, its current and upcoming offers (price, regular price, unit price, conditions, validity, page) and the same product in other catalogs. Errors: not_found for an unknown id, unavailable when no offer is valid on the current date (hint: next catalog).",
  inputSchema,
  zod,
  run,
};

export const createProductDetails = (repo?: CatalogRepository) => defineTool(productDetailsSpec, repo);
