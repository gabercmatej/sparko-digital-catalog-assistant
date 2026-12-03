import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { archiveOffers, dedupeByIdentity, recentFirst, resolveCatalogMode, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { packPrice, unitPrice } from "@/lib/pricing";
import { fold, stem, STOPWORDS, wordTokens } from "@/lib/search/normalize";
import type { Product } from "@/lib/types";
import { DIET_BASIS, defineTool, err, matchesDiet, noOffersAtAllError, offerDto, offerFacts, ok, productDto, type OfferDto, type ProductDto } from "./common";
import { s } from "./schema";
import { BANNER_FILTER, bannerFilter } from "./searchProducts";

const MODES = ["cheaper", "similar", "lactose_free"] as const;

const zod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  mode: z.enum(MODES),
  banner: bannerFilter,
  limit: z.int().min(1).max(10).nullish().transform((v) => v ?? 5),
});

const inputSchema = s.object({
  product_id: s.string("Reference product id (may have an expired offer)."),
  mode: s.enumOf(MODES, "cheaper = same kind at a lower comparable price; similar = same kind; lactose_free = same kind marked 'brez laktoze'."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter for alternatives; 'all' = every store format."),
  limit: s.int("1-10 (normally 5)."),
});

export type Alternative = ProductDto & {
  offer: OfferDto;
  similarity: { shared_words: string[]; shared_categories: string[]; score: number };
  /** Candidate minus reference (negative = cheaper), on the compared basis; null when not comparable. */
  difference: { cents: number; per: "kg" | "l" | "pack" } | null;
};
export type AlternativesData = {
  reference: ProductDto & { offer: OfferDto | null };
  mode: (typeof MODES)[number];
  basis: string;
  results: Alternative[];
};

/**
 * Occasion / meal / department buckets that say nothing about what a product is (a Halloween decoration and a grave
 * arrangement are both "dom"). Sharing only these never makes two products alternatives.
 */
export const BROAD_CATEGORIES: ReadonlySet<string> = new Set([
  "dom", "drugo", "kosilo", "vecerja", "malica", "zajtrk", "prigrizki", "sladko", "pijace", "gospodinjstvo",
  "kuhinja", "osnovna-zivila", "prilogi", "zamrznjeno", "otroci", "alkoholne-pijace",
]);

const nameStems = (p: Product) => new Set(wordTokens(fold(p.name)).filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d/.test(w)).map(stem));

/** Comparable price of a view in the given basis (per kg / l or per pack). */
function priceOn(v: OfferView, per: "kg" | "l" | "pack"): number | null {
  if (per === "pack") return packPrice(v.offer, v.product)?.cents ?? null;
  const u = unitPrice(v.offer, v.product);
  return u && u.per === per ? u.cents : null;
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const ref = await repo.getProduct(input.product_id);
  if (!ref) return err(ctx, "not_found", `Unknown product_id "${input.product_id}".`);
  const none = await noOffersAtAllError(ctx, repo);
  if (none) return none;
  const mode = await resolveCatalogMode(repo, ctx.asOf);

  // Reference offer: current if any, else the latest expired one (marked), so "cheaper than" still works after expiry.
  const refViews = (await repo.getOffersForProduct(ref.id, ctx.asOf)).filter((v) => v.status !== "upcoming");
  const refView = refViews.find((v) => v.status === "current") ?? [...refViews].sort(recentFirst)[0] ?? null;
  const refUnit = refView ? unitPrice(refView.offer, refView.product) : null;
  const basis: "kg" | "l" | "pack" = refUnit ? refUnit.per : "pack";
  const refPrice = refView ? priceOn(refView, basis) : null;
  if (input.mode === "cheaper" && refPrice === null) {
    return err(ctx, "unavailable", `"${ref.name}" has no comparable price, so cheaper alternatives cannot be determined.`);
  }

  const refStems = nameStems(ref);
  const refCats = new Set(ref.categories);
  const refHasSpecific = ref.categories.some((c) => !BROAD_CATEGORIES.has(c));
  // Archive mode: candidates come from the latest expired catalogs (status expired), never mixed with current ones.
  const pool = mode.archive ? await archiveOffers(repo, ctx.asOf, { banner: input.banner }) : await repo.activeOffers(ctx.asOf, { banner: input.banner });
  const candidates = dedupeByIdentity(pool)
    .filter((v) => v.product.identityKey !== ref.identityKey && v.product.categories.some((c) => refCats.has(c)))
    .filter((v) => input.mode !== "lactose_free" || matchesDiet(v.product, "lactose_free"));

  const scored: { v: OfferView; words: string[]; cats: string[]; score: number; diff: number | null }[] = [];
  for (const v of candidates) {
    const words = [...nameStems(v.product)].filter((w) => refStems.has(w));
    const cats = v.product.categories.filter((c) => refCats.has(c));
    // Same kind of product: a shared specific category (not just "dom" / "kosilo" …) when the reference has one,
    // otherwise a shared name word; plus the same primary category or a shared name word.
    if (refHasSpecific ? !cats.some((c) => !BROAD_CATEGORIES.has(c)) : words.length === 0) continue;
    if (words.length === 0 && v.product.categories[0] !== ref.categories[0]) continue;
    const price = priceOn(v, basis);
    const diff = price !== null && refPrice !== null ? price - refPrice : null;
    if (input.mode === "cheaper" && (diff === null || diff >= 0)) continue;
    scored.push({ v, words, cats, score: 2 * words.length + cats.length, diff });
  }
  scored.sort((a, b) => b.score - a.score || (input.mode === "cheaper" ? a.diff! - b.diff! : 0) || a.v.product.editorialRank - b.v.product.editorialRank);
  const page = scored.slice(0, input.limit);

  const facts: LedgerFact[] = [];
  let refOffer: OfferDto | null = null;
  if (refView) {
    refOffer = await offerDto(repo, refView);
    facts.push(...offerFacts(refView, refOffer));
  }
  const results: Alternative[] = [];
  for (const x of page) {
    const dto = await offerDto(repo, x.v);
    facts.push(...offerFacts(x.v, dto));
    if (x.diff !== null) facts.push({ kind: "total", ref: `difference:${x.v.product.id}`, cents: x.diff, label: "difference" });
    results.push({
      ...productDto(x.v.product),
      offer: dto,
      similarity: { shared_words: x.words, shared_categories: x.cats, score: x.score },
      difference: x.diff === null ? null : { cents: x.diff, per: basis },
    });
  }
  const data: AlternativesData = {
    reference: { ...productDto(ref), offer: refOffer },
    mode: input.mode,
    basis: `${input.mode === "lactose_free" ? DIET_BASIS.lactose_free + "; " : ""}price compared per ${basis}`,
    results,
  };
  const catalogs = [...page.map((x) => x.v.catalog.id), ...(refView ? [refView.catalog.id] : [])];
  return ok(ctx, catalogs, data, facts, [ref.id, ...page.map((x) => x.v.product.id)], [...(refView ? [refView.offer.id] : []), ...page.map((x) => x.v.offer.id)]);
}

export const findAlternativesSpec = {
  name: "find_alternatives" as const,
  description:
    "Alternatives to a product among offers valid today (same specific category or shared name words, other identity; never just the same department). mode: cheaper (lower price per kg / l, else per pack), similar, lactose_free. The reference offer may be expired and is then marked. limit 1-10. Empty results = none found.",
  inputSchema,
  zod,
  run,
};

export const createFindAlternatives = (repo?: CatalogRepository) => defineTool(findAlternativesSpec, repo);
