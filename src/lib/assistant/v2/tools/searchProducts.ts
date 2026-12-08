import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { dedupeByIdentity, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { allKnowledge, getKnowledge } from "@/lib/catalog/knowledge";
import { fold, stem, wordTokens } from "@/lib/search/normalize";
import { packPrice, unitPrice } from "@/lib/pricing";
import { brandLexicon, parseQuery, type ParsedQuery } from "@/lib/search/parser";
import { contentTerms, droppedTerms, rankProducts, type SearchHit, type VariantMatch } from "@/lib/search/ranker";
import { clarificationFor, didYouMean, vocabulary, type Clarification } from "@/lib/search/suggest";
import type { Product, Retailer } from "@/lib/types";
import {
  DIET_BASIS,
  DIETS,
  comparablePrice, derivedFor,
  defineTool,
  archiveMark,
  isLegacySurface,
  err,
  matchesDiet,
  matchesExclusion,
  noOffersAtAllError,
  offerDto,
  offerFacts,
  ok,
  pickOffer,
  productDto,
  previousOfferHint,
  upcomingHint,
  type Diet,
  type OfferDto,
  type ProductDto,
  type UpcomingHint,
} from "./common";
import { s } from "./schema";

/** Diet filter values of the strict schema: a diet or "none" (no array / union type needed). */
export const DIET_OR_NONE = [...DIETS, "none"] as const;

/** Result order: relevance (default), pack price, unit price (per kg / l; unknown last) or discount percent. */
export const SEARCH_SORTS = ["relevance", "price", "unit_price", "discount"] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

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
  // Strict schema: one diet enum ("none" = no filter) and a comma-separated string; arrays stay accepted (prefetch,
  // older callers). Fewer array-typed properties keep the strict-tool grammar within the API's size limit.
  diet: z
    .union([z.array(z.enum(DIET_OR_NONE)).max(4), z.enum(DIET_OR_NONE)])
    .nullish()
    .transform((v) => {
      const list = (v === null || v === undefined ? [] : Array.isArray(v) ? v : [v]).filter((d): d is Diet => d !== "none");
      return list.length ? [...new Set(list)] : null;
    }),
  exclude_terms: z
    .union([z.array(z.string().trim().max(40)).max(10), z.string().max(400)])
    .nullish()
    .transform((v, ctx) => {
      const list = (v === null || v === undefined ? [] : Array.isArray(v) ? v : v.split(/[,;]/)).map((w) => w.trim()).filter(Boolean);
      if (list.length > 10) ctx.addIssue({ code: "custom", message: "exclude_terms: at most 10 words" });
      if (list.some((w) => w.length > 40)) ctx.addIssue({ code: "custom", message: "exclude_terms: words up to 40 chars" });
      return list.length ? list : null;
    }),
  banner: bannerFilter,
  include_expired: z.boolean().nullish().transform((v) => v ?? false),
  // Not in the strict schema (grammar size): opt-in for callers that render status=upcoming rows without a card.
  include_upcoming: z.boolean().nullish().transform((v) => v ?? false),
  sort: z.enum(SEARCH_SORTS).nullish().transform((v) => v ?? "relevance"),
  limit: z.int().min(1).max(20).nullish().transform((v) => v ?? 8),
  offset: z.int().min(0).max(200).nullish().transform((v) => v ?? 0),
});

const inputSchema = s.object({
  query: s.string("Product words as the user said them, Slovenian (e.g. 'Coca Cola Zero', 'mleko 3,5 %', 'cenejše od skute'). 1-200 chars."),
  max_price_cents: s.int("Maximum pack price in euro cents (0-1000000). 0 = no budget (a budget in the query, 'do 5 €', still applies)."),
  diet: s.enumOf(DIET_OR_NONE, "Dietary filter (food only, by printed markers). 'none' = no filter."),
  exclude_terms: s.string("Comma-separated words to exclude, up to 10 (e.g. 'arašidi, oreščki'); products whose name contains any are dropped. '' = none."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter; 'all' = every store format."),
  include_expired: s.bool("True to also return expired offers (marked status=expired). Normally false."),
  limit: s.int("Results per page, 1-20 (normally 8)."),
  offset: s.int("Results to skip, 0-200 (normally 0)."),
});

export type SearchResult = ProductDto & {
  offer: OfferDto;
  match: {
    score: number;
    matched: string[];
    unmatched: string[];
    fuzzy: string[];
    exact: boolean;
    /** Agreement with the attribute / variant words of the query (zero, bio, 3,5 %, 1 l, 6 x): exact | partial | none. */
    variant_match: VariantMatch;
    /** Attribute / variant words of the query this product lacks (say so; never present it as that variant). */
    missing_attributes: string[];
    /**
     * True only when this row is a full answer: every content word / attribute of the query is satisfied by the word
     * itself (or an inflection, synonym, the category) and the row IS what the query names (not only a flavour,
     * ingredient, accessory or a product "brez X"). Present any other row as related / partial, never as the item.
     */
    confident: boolean;
    /** Query words this row matched only weakly: a bare prefix, a typo, a brand-name collision, a "brez X" word. */
    weak_terms: string[];
    /** full (= confident) | partial (is the named kind but misses a word) | related (flavour / ingredient / other kind) | fuzzy (typo guess only). */
    relation: "full" | "partial" | "related" | "fuzzy";
  };
  /** Archive mode / include_expired: the offer is from an expired catalog (a past price; never say it is valid now). */
  archived?: true;
};
export type SearchData = {
  query: string;
  intent: ParsedQuery["intent"];
  sort: SearchSort;
  /** True when a broad query (category / occasion words only) was diversified: one product per kind first. */
  diversified: boolean;
  results: SearchResult[];
  total: number;
  offset: number;
  dropped_terms: { term: string; reason: "no_match" | "over_budget" | "uninterpreted" }[];
  /**
   * Only when the price limit removed every match: up to 3 of those matches, cheapest first, with their real price.
   * The product exists but costs more than the limit; it is never "not in the catalogs".
   */
  over_budget?: SearchResult[];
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
  /**
   * sort=unit_price only: rows are ordered per basis group (most rows first; kg, l and piece prices are never mixed),
   * cheapest first within a group; skipped = rows with no unit price (listed last). Say which basis you compare.
   */
  unit_sort?: { groups: { per: "kg" | "l" | "kos"; count: number }[]; skipped: number };
  /**
   * "only_upcoming" (input include_upcoming only): no matching product has an offer valid today, the rows are offers of a coming catalog
   * (offer.status upcoming, from offer.valid_from; next_catalog = the earliest). Say when they start.
   */
  reason?: "only_upcoming";
  next_catalog?: UpcomingHint["next_catalog"];
  /**
   * Spelling suggestion built from words printed in the catalog ("kogurt" → "jogurt"), or null. Offer it as a question
   * ("Ste mislili …?"); results (if any) are already for the typo-tolerant reading.
   */
  did_you_mean: string | null;
  /** True when the answer should ask one short clarifying question before choosing (see clarification). */
  suggest_clarification: boolean;
  /**
   * Why to ask, or null: ambiguous_word (a colloquial word is also a brand / line, e.g. "jogi"), fuzzy_only (a word
   * matched only by typo tolerance), partial_match (a content word matched nothing), broad_query (many kinds).
   */
  clarification: Clarification | null;
  /**
   * True only when no product in the indexed catalogs matches at all (no filter, budget or banner removed anything).
   * It means "not in the indexed SPAR catalogs", never "not sold in stores".
   */
  not_in_catalog: boolean;
  /**
   * Folded brand the query named (from the catalog's brand / line words; a one-edit typo is read as that brand, see
   * did_you_mean), or null.
   */
  brand: string | null;
  /**
   * True when the query named a brand but no result row carries it (brand, line or name): the rows are other brands
   * ("pralni prašek Persil" while Persil is not on offer → Dash, Ariel). Say the brand is not on offer; never present
   * the rows as that brand.
   */
  brand_unmatched: boolean;
  /**
   * R2 top-level match state over all matching rows (over_budget rows when the budget removed every match):
   * full = at least one row is a confident full match; partial = rows exist but none satisfies every content word
   * as the named kind (related items, flavours, ingredients, partial word coverage); fuzzy = every row is only a typo
   * guess; none = no rows (see not_in_catalog for whether the catalogs have nothing at all).
   */
  match_quality: "full" | "partial" | "fuzzy" | "none";
  /**
   * Query words no single row fully satisfies (empty iff match_quality is full or none): words of the best-covering
   * row that it misses or matches only weakly; when every word was found but no row is the named kind (e.g. only a
   * mango-flavoured drink for "mango"), the words naming the kind. Say these are not in the catalogs.
   */
  unsatisfied_terms: string[];
};

/** The 41f5bd0 match report: no R2 signals (confident, weak_terms, relation). */
export type LegacyMatch = Omit<SearchResult["match"], "confident" | "weak_terms" | "relation">;
export type LegacySearchResult = Omit<SearchResult, "match"> & { match: LegacyMatch };
/**
 * R6-02: the search output the legacy pipeline's model sees, exactly the 41f5bd0 shape: no match_quality /
 * unsatisfied_terms, rows with the 41f5bd0 match report.
 */
export type LegacySearchData = Omit<SearchData, "results" | "over_budget" | "match_quality" | "unsatisfied_terms"> & {
  results: LegacySearchResult[];
  over_budget?: LegacySearchResult[];
};

const R2_MATCH_KEYS = new Set(["confident", "weak_terms", "relation"]);
const R2_DATA_KEYS = new Set(["match_quality", "unsatisfied_terms"]);

/** A copy without the given keys, in the original key order (the serialized output keeps the 41f5bd0 order). */
const without = (o: object, drop: ReadonlySet<string>): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !drop.has(k)));

const legacyRow = (row: SearchResult): LegacySearchResult =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, k === "match" ? without(v as object, R2_MATCH_KEYS) : v])) as LegacySearchResult;

/** Projects a search output to the 41f5bd0 shape: every R2 field is dropped, nothing is added, key order is kept. */
export function legacySearchData(data: SearchData): LegacySearchData {
  const out = without(data, R2_DATA_KEYS);
  out.results = data.results.map(legacyRow);
  if (data.over_budget) out.over_budget = data.over_budget.map(legacyRow);
  return out as LegacySearchData;
}

function matchDto(hit: SearchHit): SearchResult["match"] {
  return {
    score: hit.score,
    matched: hit.matched,
    unmatched: hit.unmatched,
    fuzzy: hit.fuzzy,
    exact: hit.exact,
    variant_match: hit.variantMatch,
    missing_attributes: hit.missingAttributes,
    confident: hit.confident ?? false,
    weak_terms: hit.weak ?? [],
    relation: hit.relation ?? "related",
  };
}

/** Top-level match state of the rows a search returns (R2 contract, see SearchData.match_quality). */
export function matchQuality(parsed: ParsedQuery, hits: readonly SearchHit[]): Pick<SearchData, "match_quality" | "unsatisfied_terms"> {
  if (hits.length === 0) return { match_quality: "none", unsatisfied_terms: [] };
  if (hits.some((h) => h.confident)) return { match_quality: "full", unsatisfied_terms: [] };
  const content = contentTerms(parsed);
  const best = [...hits].sort((a, b) => (b.satisfied?.length ?? 0) - (a.satisfied?.length ?? 0))[0];
  let unsatisfied = content.filter((t) => !(best.satisfied ?? []).includes(t));
  if (unsatisfied.length === 0) {
    const kind = parsed.terms.filter((t) => t.kind === "word" && !t.variant && fold(t.text) !== "brez").map((t) => t.text);
    unsatisfied = kind.length ? kind : content;
  }
  return { match_quality: hits.every((h) => h.relation === "fuzzy") ? "fuzzy" : "partial", unsatisfied_terms: unsatisfied };
}

const phrase = (s: string | null | undefined) => (s ? ` ${wordTokens(fold(s)).join(" ")} ` : " ");
/** The product carries the folded brand: in its brand, line or name, as whole words. */
export function carriesBrand(p: Pick<Product, "brand" | "line" | "name">, brand: string): boolean {
  const b = ` ${brand} `;
  return [p.brand, p.line, p.name].some((f) => phrase(f).includes(b));
}

/** Earliest upcoming offer of a product (status upcoming), or null. */
async function pickUpcoming(repo: CatalogRepository, productId: string, asOf: string): Promise<OfferView | null> {
  const views = (await repo.getOffersForProduct(productId, asOf)).filter((v) => v.status === "upcoming");
  views.sort((a, b) => (a.window.from < b.window.from ? -1 : a.window.from > b.window.from ? 1 : a.offer.id < b.offer.id ? -1 : 1));
  return views[0] ?? null;
}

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
  const legacy = isLegacySurface(ctx);
  const products = await repo.listProducts();
  const parsed = parseQuery(input.query, { brands: lexicon(products), vocabulary: vocabulary(products) });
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

  // A variant word the user asked for ("zero", "light", "bio", "brez laktoze") is not optional: a product without it is
  // a different product (Coca-Cola Original is not Coca-Cola Zero). Such hits are dropped, and when nothing is left
  // the variant lands in dropped_terms so the answer says the product is not in the catalogs.
  const variantTerms = parsed.terms.filter((t) => t.kind === "word" && t.variant).map((t) => t.text);
  const variantMissed = (hit: SearchHit) => variantTerms.some((v) => hit.unmatched.includes(v));

  // Matches removed only by the price limit: when nothing else is left they are reported as over_budget, so an
  // answer never calls a product missing when it merely costs more ("tuborg 1 €" → Tuborg costs 6,20 €).
  let overBudget: { hit: SearchHit; view: OfferView; cents: number }[] = [];
  const collect = async (pick: (productId: string) => Promise<OfferView | null>) => {
  const kept: { hit: SearchHit; view: OfferView }[] = [];
  overBudget = [];
  for (const k of Object.keys(excluded) as (keyof typeof excluded)[]) excluded[k] = 0;
  for (const hit of hits) {
    if (variantMissed(hit)) continue;
    const view = await pick(hit.product.id);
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
        if (pp) overBudget.push({ hit, view, cents: pp.cents });
        continue;
      }
    }
    kept.push({ hit, view });
  }
  return kept;
  };
  let kept = await collect((id) => pickOffer(repo, id, ctx.asOf, input.include_expired));

  // Nothing matching is on offer today, but the next catalog has it: show those rows, marked status=upcoming (with
  // their valid_from), never as current. Only when no current row matched at all.
  let onlyUpcoming = false;
  if (input.include_upcoming && kept.length === 0 && excluded.no_current_offer > 0) {
    const current = { ...excluded };
    const currentOver = overBudget;
    const up = await collect((id) => pickUpcoming(repo, id, ctx.asOf));
    if (up.length > 0) {
      kept = up;
      onlyUpcoming = true;
    } else {
      Object.assign(excluded, current);
      overBudget = currentOver;
    }
  }

  if (hits.length > 0 && kept.length === 0 && excluded.no_current_offer === hits.length) {
    // The best match with a past offer: validity facts only (catalog, dates), so the answer can say "bilo je v akciji
    // do …; trenutno ni v akciji" instead of "ni najdeno". Other catalogs may be current: scope is the product.
    let previous_offer: Awaited<ReturnType<typeof previousOfferHint>> = null;
    for (const h of hits) {
      previous_offer = await previousOfferHint(repo, h.product.id, h.product.name, ctx.asOf);
      if (previous_offer) break;
    }
    const hint = { ...(await upcomingHint(repo, ctx.asOf)), scope: "product" as const, previous_offer };
    return err(ctx, "unavailable", `Products matching "${input.query}" exist but none has an offer valid on ${ctx.asOf}.${previous_offer ? ` The latest ended offer: ${previous_offer.title}, until ${previous_offer.valid_to}.` : ""}`, hint);
  }

  // Identity dedupe keeps the preferred view per identityKey, in rank order of first occurrence.
  const byView = new Map(kept.map((k) => [k.view, k.hit]));
  let rows = dedupeByIdentity(kept.map((k) => k.view)).map((view) => ({ view, hit: byView.get(view)! }));

  let diversified = false;
  const unitSort = input.sort === "unit_price" ? unitSortInfo(rows) : undefined;
  if (input.sort !== "relevance") {
    rows = sortRows(rows, input.sort);
  } else if (parsed.intent.kind !== "search") {
    // Price intents: among the matching products, cheapest comparable price first (unknown last).
    const key = (v: OfferView) => comparablePrice(v)?.cents ?? Number.MAX_SAFE_INTEGER;
    rows = [...rows].sort((a, b) => b.hit.matched.length - a.hit.matched.length || key(a.view) - key(b.view));
  } else if (isBroad(parsed)) {
    const d = diversify(rows);
    diversified = d.some((r, i) => r !== rows[i]);
    rows = d;
  }
  // The legacy surface keeps the 41f5bd0 row order rule (no status / confidence reorder inside a match band).
  if (!legacy) rows = statusOrdered(rows, input.sort === "relevance");

  const page = rows.slice(input.offset, input.offset + input.limit);
  const results: SearchResult[] = [];
  const facts: LedgerFact[] = [];
  for (const { view, hit } of page) {
    const dto = await offerDto(repo, view);
    facts.push(...offerFacts(view, dto));
    results.push({
      ...productDto(hit.product),
      offer: dto,
      match: matchDto(hit),
      ...archiveMark(view),
    });
  }
  facts.push({ kind: "count", ref: "search_total", value: rows.length });
  if (budget !== null) facts.push({ kind: "total", ref: "search_budget", cents: budget, label: "budget" });

  // The price limit removed every match: report the best of them (most query words matched, then cheapest) with their
  // real price, and mark the words they matched as over_budget instead of no_match.
  const overRows: Row[] = [];
  const overResults: SearchResult[] = [];
  if (rows.length === 0 && overBudget.length > 0) {
    const cents = new Map(overBudget.map((o) => [o.view, o.cents]));
    const best = [...overBudget].sort((a, b) => b.hit.matched.length - a.hit.matched.length || a.cents - b.cents);
    const top = best.filter((o) => o.hit.matched.length === best[0].hit.matched.length);
    const byOverView = new Map(top.map((o) => [o.view, o.hit]));
    const views = dedupeByIdentity(top.map((o) => o.view)).sort((a, b) => cents.get(a)! - cents.get(b)!);
    for (const view of views.slice(0, 3)) overRows.push({ view, hit: byOverView.get(view)! });
    for (const { view, hit } of overRows) {
      const dto = await offerDto(repo, view);
      facts.push(...offerFacts(view, dto));
      overResults.push({
        ...productDto(hit.product),
        offer: dto,
        match: matchDto(hit),
        ...archiveMark(view),
      });
    }
  }
  // Hits dropped only for a missing variant word matched every other word: those words are in the catalogs, only the
  // variant is not ("bio mleko": milk is there, Bio milk is not), so dropped_terms names the variant, never the noun.
  // The legacy surface keeps the 41f5bd0 rule: dropped_terms from the kept rows only.
  const variantOnly =
    legacy || rows.length || overRows.length ? [] : hits.filter((h) => h.matched.length > 0 && h.unmatched.length > 0 && h.unmatched.every((u) => variantTerms.includes(u)));
  const missed = droppedTerms(parsed, [...rows.map((r) => r.hit), ...variantOnly]);
  const stillMissed = new Set(droppedTerms(parsed, overRows.map((r) => r.hit)));
  const shownHits = rows.length ? rows.map((r) => r.hit) : overRows.map((r) => r.hit);
  const clarification = clarificationFor(parsed, shownHits, { broad: isBroad(parsed), total: rows.length });
  const filtered = excluded.by_budget + excluded.by_diet + excluded.by_exclusion + excluded.by_banner;
  const notInCatalog = rows.length === 0 && overRows.length === 0 && filtered === 0 && !onlyUpcoming;

  const data: SearchData = {
    query: input.query,
    intent: parsed.intent,
    sort: input.sort,
    diversified,
    results,
    total: rows.length,
    offset: input.offset,
    dropped_terms: [
      ...missed.map((term) => ({ term, reason: overRows.length && !stillMissed.has(term) ? ("over_budget" as const) : ("no_match" as const) })),
      ...parsed.uninterpreted.map((term) => ({ term, reason: "uninterpreted" as const })),
    ],
    ...(overResults.length ? { over_budget: overResults } : {}),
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
    ...(unitSort ? { unit_sort: unitSort } : {}),
    ...(onlyUpcoming ? { reason: "only_upcoming" as const, next_catalog: (await upcomingHint(repo, ctx.asOf)).next_catalog } : {}),
    did_you_mean: didYouMean(parsed, shownHits, vocabulary(products)),
    suggest_clarification: clarification !== null,
    clarification,
    not_in_catalog: notInCatalog,
    brand: parsed.brand,
    brand_unmatched: parsed.brand !== null && ![...rows, ...overRows].some((r) => carriesBrand(r.hit.product, parsed.brand!)),
    ...matchQuality(parsed, shownHits),
  };
  const shown = [...page, ...overRows];
  return ok(
    ctx,
    shown.map((r) => r.view.catalog.id),
    legacy ? legacySearchData(data) : data,
    facts,
    shown.map((r) => r.view.product.id),
    shown.map((r) => r.view.offer.id),
  );
}

type Row = { view: OfferView; hit: SearchHit };

const tieBreak = (a: Row, b: Row) => b.hit.matched.length - a.hit.matched.length || a.view.product.editorialRank - b.view.product.editorialRank || (a.view.product.id < b.view.product.id ? -1 : a.view.product.id > b.view.product.id ? 1 : 0);

/** Comparable unit price of a row: printed / computed per kg / l, else derived from an exact pack. */
const rowUnit = (r: Row): { cents: number; per: "kg" | "l" | "kos" } | null => unitPrice(r.view.offer, r.view.product) ?? derivedFor(r.view);

function unitSortInfo(rows: readonly Row[]): { groups: { per: "kg" | "l" | "kos"; count: number }[]; skipped: number } {
  const counts = new Map<"kg" | "l" | "kos", number>();
  let skipped = 0;
  for (const r of rows) {
    const u = rowUnit(r);
    if (u) counts.set(u.per, (counts.get(u.per) ?? 0) + 1);
    else skipped++;
  }
  const order = ["kg", "l", "kos"] as const;
  const groups = [...counts].map(([per, count]) => ({ per, count })).sort((a, b) => b.count - a.count || order.indexOf(a.per) - order.indexOf(b.per));
  return { groups, skipped };
}

/** Deterministic explicit orders. Products matching more query words stay first only as a tie-break. Unknown values last. */
export function sortRows(rows: readonly Row[], sort: Exclude<SearchSort, "relevance">): Row[] {
  const MAX = Number.MAX_SAFE_INTEGER;
  const key: Record<typeof sort, (r: Row) => number> = {
    price: (r) => packPrice(r.view.offer, r.view.product)?.cents ?? MAX,
    unit_price: (r) => rowUnit(r)?.cents ?? MAX,
    discount: (r) => -(r.view.offer.discountPercent ?? -1),
  };
  if (sort === "unit_price") {
    // Within a type only: one basis group after another (largest first), never kg against pieces.
    const rank = new Map(unitSortInfo(rows).groups.map((g, i) => [g.per, i]));
    const group = (r: Row) => {
      const u = rowUnit(r);
      return u ? rank.get(u.per)! : rank.size;
    };
    return [...rows].sort((a, b) => group(a) - group(b) || key.unit_price(a) - key.unit_price(b) || tieBreak(a, b));
  }
  return [...rows].sort((a, b) => key[sort](a) - key[sort](b) || tieBreak(a, b));
}

let kindCounts: Map<string, number> | null = null;
/** How many products have this head-noun lemma (stemmed) as their kind. */
const kindCount = (s: string) => {
  if (!kindCounts) {
    kindCounts = new Map();
    for (const k of Object.values(allKnowledge())) {
      if (k.subType === "unavailable") continue;
      const ks = stem(k.subType.value);
      kindCounts.set(ks, (kindCounts.get(ks) ?? 0) + 1);
    }
  }
  return kindCounts.get(s) ?? 0;
};

/**
 * A broad query names only umbrella categories / occasions ("sadje", "nekaj sladkega", "za piknik"): no brand, no
 * attribute, and no word that is itself a product kind ("mleko", "sir", "kruh" are kinds: the user wants that kind,
 * not variety around it).
 */
export function isBroad(q: ParsedQuery): boolean {
  const words = q.terms.filter((t) => t.kind === "word");
  if (words.length === 0 || words.length !== q.terms.length || q.brand !== null) return false;
  return words.every((t) => t.kind === "word" && (!!t.occasion || (t.category !== null && Math.max(...[t.stem, ...t.alt].map(kindCount)) < 3)));
}

/** Kind of product for diversity: the head-noun lemma (knowledge layer), else the first name word. */
const kindOf = (p: Product) => {
  const k = getKnowledge(p.id);
  return k && k.subType !== "unavailable" ? k.subType.value : (p.name.toLowerCase().split(/\s+/)[0] ?? p.id);
};

/** Stable round-robin over product kinds: the best of each kind first (rank order), then the second of each, … */
export function diversify<T extends { view: OfferView }>(rows: readonly T[]): T[] {
  const seen = new Map<string, number>();
  const tagged = rows.map((r, i) => {
    const k = kindOf(r.view.product);
    const round = seen.get(k) ?? 0;
    seen.set(k, round + 1);
    return { r, i, round };
  });
  return tagged.sort((a, b) => a.round - b.round || a.i - b.i).map((t) => t.r);
}

export const searchProductsSpec = {
  name: "search_products" as const,
  // Legacy surface (C1): byte-identical to the live release 41f5bd0; never edit. Guidance for new output fields goes to coreDescription.
  description:
    "Search catalog products by free text (Slovenian). Returns ranked products with their current offer, per-term match report (matched/unmatched), dropped_terms and applied_filters. Understands '3,5 %' as an attribute, 'do 5 €' as a budget and 'cenejše od X' as a cheaper-than intent. Weak or unrelated matches are dropped: when nothing is relevant, results is empty and dropped_terms says which words found nothing — say so instead of suggesting unrelated items. When a price limit (max_price_cents or a price in the query, e.g. '1 €') removed every match, results is empty but over_budget lists those matches with their real price and dropped_terms marks the words over_budget: say the product costs more and give its price, never that it is missing. limit 1-20, offset 0-200, max_price_cents 0-1000000 (0 = no budget), exclude_terms up to 10 words. Expired offers only with include_expired; in archive mode (no catalog valid today) results come from the latest expired catalogs with status=expired and archived: true (a past price: say so, never present it as valid now). Each result has match.variant_match (exact|partial|none) and match.missing_attributes: a result missing an asked attribute (zero, bio, 3,5 %, 1 l) is NOT that variant. 'najcenejši …' in the query orders by comparable price (per kg / l), cheapest first. diet is one filter or 'none'; exclude_terms is a comma-separated string. Broad queries (sadje, nekaj sladkega) are diversified: one product per kind first. sort=unit_price compares within one basis (kg, l or piece; see unit_sort); offer.derived_unit_price (basis derived) is computed from an exact pack, not printed. did_you_mean (catalog spelling, or null): offer it as a question. suggest_clarification + clarification.reason (ambiguous_word | fuzzy_only | partial_match | broad_query): ask one short question before choosing. not_in_catalog=true means no product in the indexed SPAR catalogs matched: say it is not in the catalogs, never that SPAR does not sell it. Diet filters use printed markers only (organic = printed Bio/Eko); never claim a diet or allergen property a product does not print.",
  // Core pipeline surface: same contract plus the R2 match signals (match_quality, unsatisfied_terms, match.confident / relation / weak_terms).
  coreDescription:
    "Search catalog products by free text (Slovenian). Returns ranked products with their current offer, per-term match report (matched/unmatched), dropped_terms and applied_filters. Understands '3,5 %' as an attribute, 'do 5 €' as a budget and 'cenejše od X' as a cheaper-than intent. Weak or unrelated matches are dropped: when nothing is relevant, results is empty and dropped_terms says which words found nothing — say so instead of suggesting unrelated items. When a price limit (max_price_cents or a price in the query, e.g. '1 €') removed every match, results is empty but over_budget lists those matches with their real price and dropped_terms marks the words over_budget: say the product costs more and give its price, never that it is missing. limit 1-20, offset 0-200, max_price_cents 0-1000000 (0 = no budget), exclude_terms up to 10 words. Expired offers only with include_expired; in archive mode (no catalog valid today) results come from the latest expired catalogs with status=expired and archived: true (a past price: say so, never present it as valid now). Each result has match.variant_match (exact|partial|none) and match.missing_attributes: a result missing an asked attribute (zero, bio, 3,5 %, 1 l) is NOT that variant. match_quality (top level) says how well the rows answer the query: full = at least one row has match.confident=true (every content word satisfied and the row IS the named kind); partial = rows exist but none is a full match, and unsatisfied_terms lists the query words no row satisfies (present rows only as related / similar items, say the unsatisfied words are not in the catalogs, never that a row is them); fuzzy = only typo guesses (ask, never present them as the item); none = no rows. Per row, match.relation (full|partial|related|fuzzy) and match.weak_terms tell the same: only confident rows may be presented as the requested product. 'najcenejši …' in the query orders by comparable price (per kg / l), cheapest first. diet is one filter or 'none'; exclude_terms is a comma-separated string. Broad queries (sadje, nekaj sladkega) are diversified: one product per kind first. sort=unit_price compares within one basis (kg, l or piece; see unit_sort); offer.derived_unit_price (basis derived) is computed from an exact pack, not printed. did_you_mean (catalog spelling, or null): offer it as a question. suggest_clarification + clarification.reason (ambiguous_word | fuzzy_only | partial_match | broad_query): ask one short question before choosing. not_in_catalog=true means no product in the indexed SPAR catalogs matched: say it is not in the catalogs, never that SPAR does not sell it. Diet filters use printed markers only (organic = printed Bio/Eko); never claim a diet or allergen property a product does not print.",
  inputSchema,
  zod,
  run,
};

export const createSearchProducts = (repo?: CatalogRepository) => defineTool(searchProductsSpec, repo);

const STATUS_RANK: Record<OfferView["status"], number> = { current: 0, upcoming: 1, expired: 2 };

/**
 * Within one match band (same variant match, number of matched, typo-matched and directly matched query terms: see
 * SearchHit.directWords) a current offer never ranks below an
 * upcoming or a retained expired one. Rows keep the positions their band already holds and only reorder among
 * themselves, stably, so relevance, price sort and diversity between bands are untouched. Under relevance order a
 * confident row comes first among rows of the same band and status (status first, then confidence).
 */
export function statusOrdered<R extends { view: { status: OfferView["status"] }; hit: SearchHit }>(rows: R[], byConfidence = true): R[] {
  const bands = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const key = matchBand(r.hit);
    const at = bands.get(key);
    if (at) at.push(i);
    else bands.set(key, [i]);
  });
  const out = [...rows];
  for (const positions of bands.values()) {
    if (positions.length < 2) continue;
    const members = positions
      .map((i) => rows[i])
      .sort(
        (a, b) =>
          STATUS_RANK[a.view.status] - STATUS_RANK[b.view.status] ||
          (byConfidence ? Number(b.hit.confident ?? false) - Number(a.hit.confident ?? false) : 0),
      );
    positions.forEach((pos, k) => (out[pos] = members[k]));
  }
  return out;
}

/**
 * The match band of a hit: rows of one band are equally good matches, so offer status orders them first. Confidence is
 * not part of the band: it only breaks ties between rows of the same status (see statusOrdered), so a current row of a
 * band never ranks below an expired or upcoming one of the same band.
 */
export const matchBand = (h: SearchHit) => `${h.variantMatch}|${h.matched.length}|${h.fuzzy.length}|${h.directWords ?? 0}`;
