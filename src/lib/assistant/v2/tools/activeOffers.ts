import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { dedupeByIdentity, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { CATEGORY_WORDS, fold, stem, wordTokens } from "@/lib/search/normalize";
import { comparablePrice, defineTool, err, noActiveOffersError, offerDto, offerFacts, ok, productDto, type OfferDto, type ProductDto } from "./common";
import { s } from "./schema";
import { BANNER_FILTER, bannerFilter } from "./searchProducts";

const SORTS = ["discount", "price", "relevance"] as const;

const zod = z.strictObject({
  category: z.string().trim().max(60).nullish().transform((v) => (v ? v : null)),
  banner: bannerFilter,
  sort: z.enum(SORTS).nullish().transform((v) => v ?? "relevance"),
  include_restricted: z.boolean().nullish().transform((v) => v ?? true),
  limit: z.int().min(1).max(30).nullish().transform((v) => v ?? 10),
  offset: z.int().min(0).max(500).nullish().transform((v) => v ?? 0),
});

const inputSchema = s.object({
  category: s.string("Category slug or word, e.g. 'sir', 'pivo', 'sadje', 'mlecni-izdelki'. '' = all categories."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter; 'all' = every store format."),
  sort: s.enumOf(SORTS, "discount = highest discount % first; price = lowest comparable (unit) price first; relevance = catalog order (usual)."),
  include_restricted: s.bool("False drops offers restricted to some stores / channels. Normally true."),
  limit: s.int("1-30 (normally 10)."),
  offset: s.int("0-500 (normally 0)."),
});

export type ActiveOffersData = {
  category: string | null;
  sort: (typeof SORTS)[number];
  total: number;
  offset: number;
  results: (ProductDto & { offer: OfferDto })[];
};

/** Category slug from a slug or a (Slovenian, inflected) category word; null when unknown. */
export function resolveCategory(input: string, known: ReadonlyMap<string, number>): string | null {
  const f = fold(input).trim();
  const slug = f.replace(/\s+/g, "-");
  if (known.has(slug)) return slug;
  const words = wordTokens(f);
  for (const w of words) {
    const c = CATEGORY_WORDS[stem(w)] ?? CATEGORY_WORDS[w];
    if (c && known.has(c)) return c;
  }
  if (words.length !== 1 || stem(words[0]).length < 4) return null;
  const st = stem(words[0]);
  return [...known.keys()].sort().find((k) => k.startsWith(st) || stem(k) === st) ?? null;
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  let category: string | null = null;
  if (input.category !== null) {
    const known = await repo.categories();
    category = resolveCategory(input.category, known);
    if (!category) {
      return err(ctx, "invalid_input", `Unknown category "${input.category}".`, {
        categories: [...known.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c),
      });
    }
  }
  if ((await repo.activeOffers(ctx.asOf)).length === 0) return noActiveOffersError(ctx, repo);

  let views: OfferView[] = dedupeByIdentity(await repo.activeOffers(ctx.asOf, { category, banner: input.banner, includeRestricted: input.include_restricted }));
  if (input.sort === "discount") views = [...views].sort((a, b) => (b.offer.discountPercent ?? -1) - (a.offer.discountPercent ?? -1) || a.product.editorialRank - b.product.editorialRank);
  else if (input.sort === "price") {
    const key = (v: OfferView) => comparablePrice(v)?.cents ?? Number.MAX_SAFE_INTEGER;
    views = [...views].sort((a, b) => key(a) - key(b));
  } else views = [...views].sort((a, b) => (a.catalog.homeOrder ?? 999) - (b.catalog.homeOrder ?? 999) || a.product.editorialRank - b.product.editorialRank);

  const page = views.slice(input.offset, input.offset + input.limit);
  const results: ActiveOffersData["results"] = [];
  const facts: LedgerFact[] = [{ kind: "count", ref: "active_offers_total", value: views.length }];
  for (const v of page) {
    const dto = await offerDto(repo, v);
    facts.push(...offerFacts(v, dto));
    results.push({ ...productDto(v.product), offer: dto });
  }
  const data: ActiveOffersData = { category, sort: input.sort, total: views.length, offset: input.offset, results };
  return ok(
    ctx,
    page.map((v) => v.catalog.id),
    data,
    facts,
    page.map((v) => v.product.id),
    page.map((v) => v.offer.id),
  );
}

export const activeOffersSpec = {
  name: "get_active_offers" as const,
  description:
    "List offers valid on the current date, optionally by category and store format, deduplicated by product identity. sort: discount | price | relevance. limit 1-30, offset 0-500. Unknown category → invalid_input with the category list; nothing valid today → unavailable with the next catalog.",
  inputSchema,
  zod,
  run,
};

export const createActiveOffers = (repo?: CatalogRepository) => defineTool(activeOffersSpec, repo);
