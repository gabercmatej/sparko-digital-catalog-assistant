import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { dedupeByIdentity, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { packPrice } from "@/lib/pricing";
import { brandLexicon, parseQuery, type ParsedQuery } from "@/lib/search/parser";
import { droppedTerms, rankProducts, type SearchHit } from "@/lib/search/ranker";
import type { Product, Retailer } from "@/lib/types";
import {
  DIET_BASIS,
  DIETS,
  comparablePrice,
  defineTool,
  err,
  matchesDiet,
  matchesExclusion,
  noOffersAtAllError,
  offerDto,
  offerFacts,
  ok,
  pickOffer,
  productDto,
  upcomingHint,
  type Diet,
  type OfferDto,
  type ProductDto,
} from "./common";
import { s } from "./schema";

export const BANNERS = ["spar", "interspar", "spar-online", "despar"] as const satisfies readonly Retailer[];
/** Banner filter values of the tool schemas: a banner or "all" (no union type needed). */
export const BANNER_FILTER = [...BANNERS, "all"] as const;
/** Banner filter parser: "all", null and missing all mean no filter. */
export const bannerFilter = z
  .enum(BANNER_FILTER)
  .nullish()
  .transform((v) => (v && v !== "all" ? v : null));

const zod = z.strictObject({
  query: z.string().trim().min(1).max(200),
  max_price_cents: z.int().min(0).max(1_000_000).nullish().transform((v) => (v ? v : null)),
  diet: z.array(z.enum(DIETS)).max(4).nullish().transform((v) => (v?.length ? v : null)),
  exclude_terms: z.array(z.string().trim().min(1).max(40)).max(10).nullish().transform((v) => (v?.length ? v : null)),
  banner: bannerFilter,
  include_expired: z.boolean().nullish().transform((v) => v ?? false),
  limit: z.int().min(1).max(20).nullish().transform((v) => v ?? 8),
  offset: z.int().min(0).max(200).nullish().transform((v) => v ?? 0),
});

const inputSchema = s.object({
  query: s.string("Product words as the user said them, Slovenian (e.g. 'Coca Cola Zero', 'mleko 3,5 %', 'cenejše od skute'). 1-200 chars."),
  max_price_cents: s.int("Maximum pack price in euro cents (0-1000000). 0 = no budget (a budget in the query, 'do 5 €', still applies)."),
  diet: s.array(s.enumOf(DIETS, "Dietary filter."), "Dietary filters (food only, by printed markers). [] = none."),
  exclude_terms: s.array(s.string("Word to exclude."), "Up to 10 words; products whose name contains any are dropped. [] = none."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter; 'all' = every store format."),
  include_expired: s.bool("True to also return expired offers (marked status=expired). Normally false."),
  limit: s.int("Results per page, 1-20 (normally 8)."),
  offset: s.int("Results to skip, 0-200 (normally 0)."),
});

export type SearchResult = ProductDto & {
  offer: OfferDto;
  match: { score: number; matched: string[]; unmatched: string[]; fuzzy: string[]; exact: boolean };
};
export type SearchData = {
  query: string;
  intent: ParsedQuery["intent"];
  results: SearchResult[];
  total: number;
  offset: number;
  dropped_terms: { term: string; reason: "no_match" | "uninterpreted" }[];
  ignored_words: string[];
  applied_filters: {
    max_price_cents: number | null;
    budget_source: "input" | "query" | null;
    diet: { diet: Diet; basis: string }[];
    exclude_terms: string[];
    banner: string | null;
    include_expired: boolean;
  };
  excluded: { by_budget: number; by_diet: number; by_exclusion: number; by_banner: number; no_current_offer: number };
};

const lexiconCache = new WeakMap<readonly Product[], string[]>();
function lexicon(products: readonly Product[]): string[] {
  let l = lexiconCache.get(products);
  if (!l) {
    l = brandLexicon(products);
    lexiconCache.set(products, l);
  }
  return l;
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const products = await repo.listProducts();
  const parsed = parseQuery(input.query, { brands: lexicon(products) });
  const hits = rankProducts(products, parsed);

  // Before the first catalog nothing can be shown; in archive mode the latest expired catalogs answer (status expired).
  if (!input.include_expired) {
    const none = await noOffersAtAllError(ctx, repo);
    if (none) return none;
  }
  // Nothing relevant enough (see the ranker's relevance floor) is an honest, empty ok result: every term lands in
  // dropped_terms as no_match rather than padding the list with unrelated products.

  const budget = input.max_price_cents ?? parsed.budgetCents;
  const budgetSource = input.max_price_cents !== null ? "input" : parsed.budgetCents !== null ? "query" : null;
  const excluded = { by_budget: 0, by_diet: 0, by_exclusion: 0, by_banner: 0, no_current_offer: 0 };
  const kept: { hit: SearchHit; view: OfferView }[] = [];

  // A variant word the user asked for ("zero", "light", "bio", "brez laktoze") is not optional: a product without it is
  // a different product (Coca-Cola Original is not Coca-Cola Zero). Such hits are dropped, and when nothing is left
  // the variant lands in dropped_terms so the answer says the product is not in the catalogs.
  const variantTerms = parsed.terms.filter((t) => t.kind === "word" && t.variant).map((t) => t.text);
  const variantMissed = (hit: SearchHit) => variantTerms.some((v) => hit.unmatched.includes(v));

  for (const hit of hits) {
    if (variantMissed(hit)) continue;
    const view = await pickOffer(repo, hit.product.id, ctx.asOf, input.include_expired);
    if (!view) {
      excluded.no_current_offer++;
      continue;
    }
    if (input.banner && view.catalog.retailer !== input.banner) {
      excluded.by_banner++;
      continue;
    }
    if (input.diet && !input.diet.every((d) => matchesDiet(hit.product, d))) {
      excluded.by_diet++;
      continue;
    }
    if (input.exclude_terms && matchesExclusion(hit.product, input.exclude_terms)) {
      excluded.by_exclusion++;
      continue;
    }
    if (budget !== null) {
      const pp = packPrice(view.offer, hit.product);
      if (!pp || pp.cents > budget) {
        excluded.by_budget++;
        continue;
      }
    }
    kept.push({ hit, view });
  }

  if (hits.length > 0 && kept.length === 0 && excluded.no_current_offer === hits.length) {
    const hint = await upcomingHint(repo, ctx.asOf);
    return err(ctx, "unavailable", `Products matching "${input.query}" exist but none has an offer valid on ${ctx.asOf}.`, hint);
  }

  // Identity dedupe keeps the preferred view per identityKey, in rank order of first occurrence.
  const byView = new Map(kept.map((k) => [k.view, k.hit]));
  let rows = dedupeByIdentity(kept.map((k) => k.view)).map((view) => ({ view, hit: byView.get(view)! }));

  if (parsed.intent.kind !== "search") {
    // Price intents: among the matching products, cheapest comparable price first (unknown last).
    const key = (v: OfferView) => comparablePrice(v)?.cents ?? Number.MAX_SAFE_INTEGER;
    rows = [...rows].sort((a, b) => b.hit.matched.length - a.hit.matched.length || key(a.view) - key(b.view));
  }

  const page = rows.slice(input.offset, input.offset + input.limit);
  const results: SearchResult[] = [];
  const facts: LedgerFact[] = [];
  for (const { view, hit } of page) {
    const dto = await offerDto(repo, view);
    facts.push(...offerFacts(view, dto));
    results.push({
      ...productDto(hit.product),
      offer: dto,
      match: { score: hit.score, matched: hit.matched, unmatched: hit.unmatched, fuzzy: hit.fuzzy, exact: hit.exact },
    });
  }
  facts.push({ kind: "count", ref: "search_total", value: rows.length });
  if (budget !== null) facts.push({ kind: "total", ref: "search_budget", cents: budget, label: "budget" });

  const data: SearchData = {
    query: input.query,
    intent: parsed.intent,
    results,
    total: rows.length,
    offset: input.offset,
    dropped_terms: [
      ...droppedTerms(
        parsed,
        rows.map((r) => r.hit),
      ).map((term) => ({ term, reason: "no_match" as const })),
      ...parsed.uninterpreted.map((term) => ({ term, reason: "uninterpreted" as const })),
    ],
    ignored_words: parsed.ignored,
    applied_filters: {
      max_price_cents: budget,
      budget_source: budgetSource,
      diet: (input.diet ?? []).map((d) => ({ diet: d, basis: DIET_BASIS[d] })),
      exclude_terms: input.exclude_terms ?? [],
      banner: input.banner,
      include_expired: input.include_expired,
    },
    excluded,
  };
  return ok(
    ctx,
    page.map((r) => r.view.catalog.id),
    data,
    facts,
    page.map((r) => r.view.product.id),
    page.map((r) => r.view.offer.id),
  );
}

export const searchProductsSpec = {
  name: "search_products" as const,
  description:
    "Search catalog products by free text (Slovenian). Returns ranked products with their current offer, per-term match report (matched/unmatched), dropped_terms and applied_filters. Understands '3,5 %' as an attribute, 'do 5 €' as a budget and 'cenejše od X' as a cheaper-than intent. Weak or unrelated matches are dropped: when nothing is relevant, results is empty and dropped_terms says which words found nothing — say so instead of suggesting unrelated items. limit 1-20, offset 0-200, max_price_cents 0-1000000 (0 = no budget), exclude_terms up to 10. Expired offers only with include_expired.",
  inputSchema,
  zod,
  run,
};

export const createSearchProducts = (repo?: CatalogRepository) => defineTool(searchProductsSpec, repo);
