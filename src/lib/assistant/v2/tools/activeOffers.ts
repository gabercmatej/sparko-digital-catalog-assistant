import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { dedupeByIdentity, latestExpiredWindow, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { chatArchiveIds, chatArchivePool, chatCatalogMode, retentionOn } from "../retention";
import { getKnowledge, valueOf } from "@/lib/catalog/knowledge";
import { CATEGORY_WORDS, fold, stem, wordTokens } from "@/lib/search/normalize";
import { comparablePrice, defineTool, err, noActiveOffersError, offerDto, offerFacts, ok, productDto, upcomingHint, type OfferDto, type ProductDto, type UpcomingHint } from "./common";
import { s } from "./schema";
import { BANNER_FILTER, bannerFilter } from "./searchProducts";

const SORTS = ["discount", "savings", "price", "relevance"] as const;
const SCOPES = ["current", "latest_archive"] as const;

const zod = z.strictObject({
  category: z.string().trim().max(60).nullish().transform((v) => (v ? v : null)),
  banner: bannerFilter,
  sort: z.enum(SORTS).nullish().transform((v) => v ?? "relevance"),
  // Not in the strict schema (grammar size): missing = auto, i.e. current offers, or in archive mode the latest
  // archived offers. An explicit "current" keeps the empty no_current_catalog answer in archive mode.
  // "auto" is accepted too, so parse(parse(x)) equals parse(x) (the orchestrator may hand a parsed input back).
  scope: z.enum([...SCOPES, "auto"]).nullish().transform((v) => v ?? "auto"),
  include_restricted: z.boolean().nullish().transform((v) => v ?? true),
  limit: z.int().min(1).max(30).nullish().transform((v) => v ?? 10),
  offset: z.int().min(0).max(500).nullish().transform((v) => v ?? 0),
});

const inputSchema = s.object({
  category: s.string("Category slug or word, e.g. 'sir', 'pivo', 'sadje', 'mlecni-izdelki'. '' = all categories (also 'all', 'vse'; time / offer words like 'ta teden', 'akcije' are ignored)."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter; 'all' = every store format."),
  sort: s.enumOf(
    SORTS,
    "discount = highest discount % first ('najbolj znižano'); savings = largest saving in euros per pack first; price = lowest comparable (unit) price first; relevance = catalog order (usual).",
  ),
  // include_restricted (default true) stays zod-only: grammar budget (S5 moved its weight to find_recipes servings).
  limit: s.int("1-30 (normally 10)."),
  offset: s.int("0-500 (normally 0)."),
});

export type ActiveOffersData = {
  category: string | null;
  sort: (typeof SORTS)[number];
  scope: (typeof SCOPES)[number];
  total: number;
  offset: number;
  /** 1-based rank of each result in the sorted list = offset + index + 1. */
  /** archived: true on every row of an archive answer (offers of an expired catalog, offer.status expired). */
  results: (ProductDto & { rank: number; offer: OfferDto; savings_cents: number | null; archived?: true })[];
  /**
   * True when an unfiltered discount / savings list was spread across categories (at most 2 per category in every
   * 10 ranks), so the first page is not one department. Order within a category is unchanged.
   */
  spread?: boolean;
  /**
   * no_current_catalog = nothing is valid today (archive mode): results are the latest archived offers (status
   * expired), or empty when scope "current" was asked explicitly; no_archive = scope latest_archive but no catalog
   * has expired yet (results empty). null otherwise.
   */
  reason: "no_current_catalog" | "no_archive" | null;
  /** Window of the latest expired catalogs (archive mode, or scope latest_archive), else null. */
  latest_archive: { valid_from: string; valid_to: string; catalog_ids: string[] } | null;
  next_catalog: UpcomingHint["next_catalog"];
};

/** Saving per pack in cents (regular − price), only for pack prices with a printed regular price. */
export function savingsCents(v: OfferView): number | null {
  const o = v.offer;
  if (o.priceUnit !== "pack" || o.regularPriceCents === null || o.regularPriceCents <= o.priceCents) return null;
  return o.regularPriceCents - o.priceCents;
}

/** Deterministic order of an offer list (ties: editorial rank, then product id). */
export function sortOffers(views: readonly OfferView[], sort: (typeof SORTS)[number]): OfferView[] {
  const tie = (a: OfferView, b: OfferView) => a.product.editorialRank - b.product.editorialRank || (a.product.id < b.product.id ? -1 : a.product.id > b.product.id ? 1 : 0);
  const price = (v: OfferView) => comparablePrice(v)?.cents ?? Number.MAX_SAFE_INTEGER;
  const cmp: Record<(typeof SORTS)[number], (a: OfferView, b: OfferView) => number> = {
    discount: (a, b) => (b.offer.discountPercent ?? -1) - (a.offer.discountPercent ?? -1) || (savingsCents(b) ?? -1) - (savingsCents(a) ?? -1) || tie(a, b),
    savings: (a, b) => (savingsCents(b) ?? -1) - (savingsCents(a) ?? -1) || (b.offer.discountPercent ?? -1) - (a.offer.discountPercent ?? -1) || tie(a, b),
    price: (a, b) => price(a) - price(b) || tie(a, b),
    relevance: (a, b) => (a.catalog.homeOrder ?? 999) - (b.catalog.homeOrder ?? 999) || tie(a, b),
  };
  return [...views].sort(cmp[sort]);
}

/** Category key for spreading: knowledge category, else the product's primary category, else its department. */
function spreadKey(v: OfferView): string {
  const k = getKnowledge(v.product.id);
  return (k && valueOf(k.category)) ?? v.product.categories[0] ?? (k && valueOf(k.department)) ?? "other";
}

/**
 * Spread an unfiltered ranked list across categories: in every block of `block` ranks at most `cap` offers of one
 * category; the rest keep their order and move to the next block with room. Deterministic, order-preserving within a
 * category, and nothing is dropped (the same offers, only re-ranked).
 */
export function spreadByCategory(sorted: readonly OfferView[], block = 10, cap = 2): OfferView[] {
  const out: OfferView[] = [];
  let pending = [...sorted];
  while (pending.length > 0) {
    const used = new Map<string, number>();
    const deferred: OfferView[] = [];
    let taken = 0;
    for (const v of pending) {
      const key = spreadKey(v);
      if (taken < block && (used.get(key) ?? 0) < cap) {
        used.set(key, (used.get(key) ?? 0) + 1);
        out.push(v);
        taken++;
      } else deferred.push(v);
    }
    // A block that could not be filled with distinct categories is topped up in plain order.
    if (taken < block) {
      const fill = deferred.splice(0, block - taken);
      out.push(...fill);
    }
    pending = deferred;
  }
  return out;
}

/**
 * Folded words that never name a category: "all" words, offer / time framing ("akcije ta teden", "this week",
 * "aktualni katalog"). A category argument made only of them (or of nothing, e.g. "*") means every category.
 */
const NO_CATEGORY_WORD =
  /^(all|any|every(thing)?|vs[eia]h?|vsega|vsak\w*|kater\w*|kategorij\w*|categor\w*|ta|ti|to|te|teden|tedn\w*|tedensk\w*|this|week\w*|akcij\w*|popust\w*|ponudb\w*|aktualn\w*|katalog\w*|danes|today|current\w*|trenutn\w*|offers?|deals?|sales?|zdaj|sedaj|nov[aoei]?|najnovejs\w*|znizan\w*|ugodn\w*|cen[aeio]?|izdel\w*|products?|v|na|za|iz|in|the|of|from|on)$/;

/**
 * Splits a category argument into its content words; null when it holds none (every category). Pure.
 * "ta teden" → null, "vse akcije" → null, "*" → null, "akcije sir" → "sir".
 */
export function categoryContent(input: string): string | null {
  const words = wordTokens(fold(input)).filter((w) => !NO_CATEGORY_WORD.test(w));
  return words.length ? words.join(" ") : null;
}

/** English category words (singular; a trailing "s" / "es" is stripped) → category slug, for English questions. */
const ENGLISH_CATEGORY: Record<string, string> = {
  cheese: "sir", beer: "pivo", wine: "vino", fruit: "sadje", vegetable: "zelenjava", veggie: "zelenjava",
  meat: "meso", poultry: "perutnina", chicken: "perutnina", fish: "ribe", seafood: "ribe", bread: "kruh",
  bakery: "pekovsko", pastry: "pekovsko", coffee: "kava", tea: "caj", juice: "sokovi", water: "voda",
  drink: "pijace", beverage: "pijace", yogurt: "jogurti", yoghurt: "jogurti", milk: "mlecni-izdelki",
  dairy: "mlecni-izdelki", sweet: "sladkarije", candy: "sladkarije", chocolate: "sladkarije", dessert: "slascice",
  snack: "grickalke", chip: "grickalke", pasta: "testenine", spice: "zacimbe", sauce: "omake", spread: "namazi",
  frozen: "zamrznjeno", cereal: "zita", breakfast: "zajtrk", lunch: "kosilo", dinner: "vecerja",
  alcohol: "alkoholne-pijace", liquor: "alkoholne-pijace", spirit: "alkoholne-pijace", deli: "mesni-izdelki",
  sausage: "mesni-izdelki", ham: "mesni-izdelki", cleaning: "cistila", cleaner: "cistila", detergent: "cistila",
  hygiene: "higiena", toiletry: "higiena", cosmetic: "nega", beauty: "nega", household: "gospodinjstvo",
  home: "dom", garden: "vrt", kitchen: "kuhinja", textile: "tekstil", pets: "hisni-ljubljencki", "pet food": "hisni-ljubljencki",
  kid: "otroci", children: "otroci", baby: "otroska-hrana", staple: "osnovna-zivila", grocery: "osnovna-zivila",
  "side dish": "prilogi", side: "prilogi",
};
const englishCategory = (w: string) =>
  ENGLISH_CATEGORY[w] ?? (w.endsWith("es") ? ENGLISH_CATEGORY[w.slice(0, -2)] : undefined) ?? (w.endsWith("s") ? ENGLISH_CATEGORY[w.slice(0, -1)] : undefined);

/** Category slug from a slug or a (Slovenian, inflected, or English) category word; null when unknown. */
export function resolveCategory(input: string, known: ReadonlyMap<string, number>): string | null {
  const f = fold(input).trim();
  const slug = f.replace(/\s+/g, "-");
  if (known.has(slug)) return slug;
  const en = ENGLISH_CATEGORY[f];
  if (en && known.has(en)) return en;
  const words = wordTokens(f);
  for (const w of words) {
    const c = CATEGORY_WORDS[stem(w)] ?? CATEGORY_WORDS[w] ?? englishCategory(w);
    if (c && known.has(c)) return c;
  }
  if (words.length !== 1 || stem(words[0]).length < 4) return null;
  const st = stem(words[0]);
  return [...known.keys()].sort().find((k) => k.startsWith(st) || stem(k) === st) ?? null;
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  let category: string | null = null;
  // "all" / "vse" / "*" / "ta teden" / "akcije" … carry no category: the unfiltered list, never an error.
  const content = input.category === null ? null : categoryContent(input.category);
  if (content !== null) {
    const known = await repo.categories();
    category = resolveCategory(input.category!, known) ?? resolveCategory(content, known);
    if (!category) {
      return err(ctx, "invalid_input", `Unknown category "${input.category}". For a product word use search_products with this word as the query; for every category pass category "".`, {
        categories: [...known.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c),
        use_search: content,
      });
    }
  }
  const mode = await chatCatalogMode(repo, ctx.asOf);
  const next = (await upcomingHint(repo, ctx.asOf)).next_catalog;
  const filters = { category, banner: input.banner, includeRestricted: input.include_restricted };
  const scope: (typeof SCOPES)[number] = input.scope === "auto" ? (mode.archive ? "latest_archive" : "current") : input.scope;
  const base = { category, sort: input.sort, scope, offset: input.offset, next_catalog: next };
  const window = (w: { validFrom: string; validTo: string; catalogIds: string[] } | null) =>
    w ? { valid_from: w.validFrom, valid_to: w.validTo, catalog_ids: [...w.catalogIds] } : null;

  let views: OfferView[];
  let latest: ActiveOffersData["latest_archive"] = null;
  if (scope === "latest_archive") {
    latest = window(mode.archive ?? (await retainedWindow(repo, ctx.asOf)) ?? latestExpiredWindow(await repo.listPublications(), ctx.asOf));
    if (!latest) {
      const data: ActiveOffersData = { ...base, total: 0, results: [], reason: "no_archive", latest_archive: null };
      return ok(ctx, [], data, [{ kind: "count", ref: "active_offers_total", value: 0 }], [], []);
    }
    views = await chatArchivePool(repo, ctx.asOf, filters, true);
  } else {
    if (mode.archive) {
      // Nothing is valid today: an empty list, never expired offers presented as current. The latest archive window
      // and the next catalog let the answer say so and offer the archived offers (scope latest_archive).
      latest = window(mode.archive);
      const facts: LedgerFact[] = [
        { kind: "count", ref: "active_offers_total", value: 0 },
        { kind: "date", ref: "latest_archive", iso: latest!.valid_from, label: "valid_from" },
        { kind: "date", ref: "latest_archive", iso: latest!.valid_to, label: "valid_to" },
      ];
      if (next) facts.push({ kind: "date", ref: next.catalog_id, iso: next.valid_from, label: "valid_from" }, { kind: "date", ref: next.catalog_id, iso: next.valid_to, label: "valid_to" });
      const data: ActiveOffersData = { ...base, total: 0, results: [], reason: "no_current_catalog", latest_archive: latest };
      return ok(ctx, [], data, facts, [], []);
    }
    if ((await repo.activeOffers(ctx.asOf)).length === 0) return noActiveOffersError(ctx, repo);
    views = await repo.activeOffers(ctx.asOf, filters);
    // Retention policy: offers of the retained catalogs past their printed validity stay listed (status expired,
    // archived: true, after every current one), never as current.
    if (retentionOn()) views = [...views, ...(await chatArchivePool(repo, ctx.asOf, filters))];
  }

  const deduped = sortOffers(dedupeByIdentity(views), input.sort);
  const ranked = scope === "current" ? [...deduped.filter((v) => v.status !== "expired"), ...deduped.filter((v) => v.status === "expired")] : deduped;
  const spread = category === null && (input.sort === "discount" || input.sort === "savings");
  const sorted = spread ? spreadByCategory(ranked) : ranked;
  const archived = scope === "latest_archive";
  const page = sorted.slice(input.offset, input.offset + input.limit);
  const results: ActiveOffersData["results"] = [];
  const facts: LedgerFact[] = [{ kind: "count", ref: "active_offers_total", value: sorted.length }];
  if (latest) facts.push({ kind: "date", ref: "latest_archive", iso: latest.valid_from, label: "valid_from" }, { kind: "date", ref: "latest_archive", iso: latest.valid_to, label: "valid_to" });
  for (const [i, v] of page.entries()) {
    const dto = await offerDto(repo, v);
    const saving = savingsCents(v);
    facts.push(...offerFacts(v, dto), { kind: "count", ref: `rank:${v.offer.id}`, value: input.offset + i + 1 });
    if (saving !== null) facts.push({ kind: "total", ref: `savings:${v.offer.id}`, cents: saving, label: "savings" });
    results.push({ ...productDto(v.product), rank: input.offset + i + 1, offer: dto, savings_cents: saving, ...(archived || v.status === "expired" ? { archived: true as const } : {}) });
  }
  const reason: ActiveOffersData["reason"] = mode.archive ? "no_current_catalog" : null;
  if (mode.archive && next) facts.push({ kind: "date", ref: next.catalog_id, iso: next.valid_from, label: "valid_from" }, { kind: "date", ref: next.catalog_id, iso: next.valid_to, label: "valid_to" });
  const data: ActiveOffersData = { ...base, total: sorted.length, results, reason, latest_archive: latest, ...(spread ? { spread } : {}) };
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
    "List offers valid on the current date, optionally by category and store format, deduplicated by product identity, ranked (rank 1 = first). Without a category, discount / savings lists are spread across categories (spread: true, at most 2 per category in each 10 ranks). sort: discount ('najbolj znižano') | savings | price | relevance. limit 1-30, offset 0-500. When no catalog is valid today (reason no_current_catalog) the list holds the offers of the most recent, already expired catalogs (status expired, archived: true, window in latest_archive; say they are from the last catalog and no longer valid — never present them as current) plus next_catalog when known. category '', 'all', 'vse' or only time / offer words ('ta teden', 'akcije') = every category. A product word that is no category (e.g. 'čokolada') → invalid_input with the category list and use_search (call search_products with it); before the first catalog → unavailable with the next catalog.",
  inputSchema,
  zod,
  run,
};

export const createActiveOffers = (repo?: CatalogRepository) => defineTool(activeOffersSpec, repo);

/** Retention policy, current mode: the retained catalogs that have started (their expired offers stay quotable). */
async function retainedWindow(repo: CatalogRepository, asOf: string): Promise<{ validFrom: string; validTo: string; catalogIds: string[] } | null> {
  if (!retentionOn()) return null;
  const ids = new Set(await chatArchiveIds(repo, asOf));
  const pubs = (await repo.listPublications()).filter((p) => ids.has(p.id) && p.validTo < asOf);
  if (!pubs.length) return null;
  return { validFrom: pubs.map((p) => p.validFrom).sort()[0], validTo: pubs.map((p) => p.validTo).sort().at(-1)!, catalogIds: pubs.map((p) => p.id).sort() };
}
