import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { dedupeByIdentity, recentFirst, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { chatArchivePool, chatCatalogMode, retentionOn } from "../retention";
import { packPrice, unitPrice } from "@/lib/pricing";
import { fold, stem, STOPWORDS, wordTokens } from "@/lib/search/normalize";
import type { Product } from "@/lib/types";
import { archiveMark, DIET_BASIS, defineTool, type Diet, err, matchesDiet, noOffersAtAllError, offerDto, offerFacts, ok, productDto, type OfferDto, type ProductDto } from "./common";
import { attributeFacts, differences, sameForm, sizeRatio, type AttributeFacts, type Difference } from "./differences";
import { s } from "./schema";
import { BANNER_FILTER, bannerFilter } from "./searchProducts";

/**
 * cheaper / similar: same kind; larger / smaller: same kind, bigger / smaller pack (same unit); same_line: same brand
 * (and line when known), any kind; lactose_free / vegan / vegetarian / gluten_free / organic: same kind meeting the diet.
 */
const MODES = ["cheaper", "similar", "larger", "smaller", "same_line", "lactose_free", "vegan", "vegetarian", "gluten_free", "organic"] as const;
type Mode = (typeof MODES)[number];
const DIET_MODES = new Set<Mode>(["lactose_free", "vegan", "vegetarian", "gluten_free", "organic"]);

const zod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  mode: z.enum(MODES),
  banner: bannerFilter,
  limit: z.int().min(1).max(10).nullish().transform((v) => v ?? 5),
});

const inputSchema = s.object({
  product_id: s.string("Reference product id (may have an expired offer)."),
  mode: s.enumOf(MODES, "cheaper = same kind at a lower comparable price; similar = same kind; larger / smaller = same kind in a bigger / smaller pack; same_line = other products of the same brand / line; lactose_free / vegan / vegetarian / gluten_free / organic = same kind meeting that diet (printed marker; organic = printed Bio/Eko)."),
  banner: s.enumOf(BANNER_FILTER, "Store format filter for alternatives; 'all' = every store format."),
  // limit (1-10, default 5) stays zod-only: grammar budget (S5 moved its weight to price_basket grams).
});

export type Alternative = ProductDto & {
  offer: OfferDto;
  similarity: { shared_words: string[]; shared_categories: string[]; score: number; same_kind: boolean };
  /** Attribute differences vs the reference (kind, brand, pack size, fat %, variants, diet, form). Say them; never hide them. */
  differences: Difference[];
  /** Candidate pack size / reference pack size (same unit), null when not comparable. */
  size_ratio: number | null;
  /** Candidate minus reference (negative = cheaper), on the compared basis; null when not comparable. */
  difference: { cents: number; per: "kg" | "l" | "pack" } | null;
  /**
   * cheaper only, set when no same-form product was cheaper: "form" = a different form of the same kind (ground vs
   * beans, a drink vs beans; see the form difference); "basis" = cheaper per pack only, not per kg / l (see
   * unit_difference). Say it; never present such a row as a like-for-like cheaper version.
   */
  relaxed?: ("form" | "basis")[];
  /** Relaxed "basis" rows: candidate minus reference per kg / l (positive = dearer per unit); null when not comparable. */
  unit_difference?: { cents: number; per: "kg" | "l" } | null;
  /** Offer of an expired catalog (archive mode): a past price, never valid now. */
  archived?: true;
};
export type AlternativesData = {
  reference: ProductDto & { offer: OfferDto | null; facts: AttributeFacts; archived?: true };
  mode: Mode;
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

/**
 * Printed variants that change what the product is for the buyer (alcohol-free beer, zero cola, lactose-free milk):
 * a cheaper alternative must match the reference on every one of them, in both directions.
 */
const STRICT_VARIANTS: ReadonlySet<string> = new Set(["brezalkoholno", "brez_sladkorja", "zero", "light", "brez_laktoze", "brez_glutena", "vegan"]);
const STRICT_DIET: ReadonlySet<string> = new Set(["alcohol_free", "sugar_free", "lactose_free", "gluten_free", "vegan"]);
const strictKey = (f: AttributeFacts) =>
  [...f.variants.filter((v) => STRICT_VARIANTS.has(v)), ...f.diet.filter((d) => STRICT_DIET.has(d))].sort().join();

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
  const mode = await chatCatalogMode(repo, ctx.asOf);

  // Reference offer: current if any, else the latest expired one (marked), so "cheaper than" still works after expiry.
  const refViews = (await repo.getOffersForProduct(ref.id, ctx.asOf)).filter((v) => v.status !== "upcoming");
  const refView = refViews.find((v) => v.status === "current") ?? [...refViews].sort(recentFirst)[0] ?? null;
  const refUnit = refView ? unitPrice(refView.offer, refView.product) : null;
  const basis: "kg" | "l" | "pack" = refUnit ? refUnit.per : "pack";
  const refPrice = refView ? priceOn(refView, basis) : null;
  if (input.mode === "cheaper" && refPrice === null) {
    return err(ctx, "unavailable", `"${ref.name}" has no comparable price, so cheaper alternatives cannot be determined.`);
  }

  const refFacts = attributeFacts(ref);
  if ((input.mode === "larger" || input.mode === "smaller") && !refFacts.pack_total) {
    return err(ctx, "unavailable", `"${ref.name}" has no known pack size, so ${input.mode} packs cannot be determined.`);
  }
  if (input.mode === "same_line" && !ref.brand && !ref.line) {
    return err(ctx, "unavailable", `"${ref.name}" has no brand or line, so other products of the same line cannot be determined.`);
  }
  const sameLine = (p: Product) => (ref.line && p.line ? p.line === ref.line : !!ref.brand && p.brand === ref.brand);
  const refStems = nameStems(ref);
  const refCats = new Set(ref.categories);
  const refHasSpecific = ref.categories.some((c) => !BROAD_CATEGORIES.has(c));
  // Archive mode: candidates come from the latest expired catalogs (status expired), never mixed with current ones.
  // Retention policy: the retained catalogs' expired offers stay candidates in current mode too (dedupe prefers current).
  const pool = mode.archive
    ? await chatArchivePool(repo, ctx.asOf, { banner: input.banner })
    : [...(await repo.activeOffers(ctx.asOf, { banner: input.banner })), ...(retentionOn() ? await chatArchivePool(repo, ctx.asOf, { banner: input.banner }) : [])];
  const candidates = dedupeByIdentity(pool)
    .filter((v) => v.product.identityKey !== ref.identityKey)
    .filter((v) => (input.mode === "same_line" ? sameLine(v.product) : v.product.categories.some((c) => refCats.has(c))))
    .filter((v) => !DIET_MODES.has(input.mode) || matchesDiet(v.product, input.mode as Diet));

  type Scored = {
    v: OfferView;
    words: string[];
    cats: string[];
    score: number;
    diff: number | null;
    per: "kg" | "l" | "pack";
    sameKind: boolean;
    facts: AttributeFacts;
    ratio: number | null;
    relaxed?: ("form" | "basis")[];
    unitDiff?: { cents: number; per: "kg" | "l" } | null;
  };
  const scored: Scored[] = [];
  // cheaper: other forms are kept aside and used only when no same-form product is cheaper.
  const otherForm: Scored[] = [];
  const refStrict = strictKey(refFacts);
  const refPack = refView ? packPrice(refView.offer, refView.product)?.cents ?? null : null;
  for (const v of candidates) {
    const words = [...nameStems(v.product)].filter((w) => refStems.has(w));
    const cats = v.product.categories.filter((c) => refCats.has(c));
    const facts = attributeFacts(v.product);
    const sameKind = refFacts.kind !== null && facts.kind === refFacts.kind;
    if (input.mode !== "same_line") {
      // Same kind of product: a shared specific category (not just "dom" / "kosilo" …) when the reference has one,
      // otherwise a shared name word; plus the same primary category or a shared name word.
      if (refHasSpecific ? !cats.some((c) => !BROAD_CATEGORIES.has(c)) : words.length === 0) continue;
      if (words.length === 0 && !sameKind && v.product.categories[0] !== ref.categories[0]) continue;
    }
    const price = priceOn(v, basis);
    const diff = price !== null && refPrice !== null ? price - refPrice : null;
    const ratio = sizeRatio(refFacts, facts);
    if (input.mode === "cheaper") {
      // Never a silent substitute: a different printed kind needs a shared name word, and strict variants must match.
      if (refFacts.kind && facts.kind && !sameKind && words.length === 0) continue;
      if (strictKey(facts) !== refStrict) continue;
      const score = (sameKind ? 3 : 0) + 2 * words.length + cats.length;
      if (sameForm(refFacts, facts) === false) {
        const packDiff = refPack !== null ? (packPrice(v.offer, v.product)?.cents ?? null) : null;
        const pd = packDiff !== null && refPack !== null ? packDiff - refPack : null;
        if (diff !== null && diff < 0) otherForm.push({ v, words, cats, score, diff, per: basis, sameKind, facts, ratio, relaxed: ["form"] });
        else if (pd !== null && pd < 0 && basis !== "pack") {
          otherForm.push({ v, words, cats, score, diff: pd, per: "pack", sameKind, facts, ratio, relaxed: ["form", "basis"], unitDiff: diff === null ? null : { cents: diff, per: basis } });
        }
        continue;
      }
      if (diff === null || diff >= 0) continue;
    }
    // A bigger / smaller pack of a different product kind (cream for milk) is not a pack-size alternative.
    if ((input.mode === "larger" || input.mode === "smaller") && refFacts.kind !== null && !sameKind) continue;
    if (input.mode === "larger" && (ratio === null || ratio <= 1)) continue;
    if (input.mode === "smaller" && (ratio === null || ratio >= 1)) continue;
    // Same kind (head-noun lemma) is the strongest similarity signal; then shared name words, then categories.
    scored.push({ v, words, cats, score: (sameKind ? 3 : 0) + 2 * words.length + cats.length, diff, per: basis, sameKind, facts, ratio });
  }
  if (input.mode === "cheaper" && scored.length === 0 && otherForm.length > 0) {
    // Relaxed: the same measured dimension first (ground coffee before a coffee drink for beans), then like-for-like
    // basis before per-pack only, then the price difference.
    const dim = (x: Scored) => (refFacts.measure && x.facts.measure === refFacts.measure ? 0 : 1);
    otherForm.sort((a, b) => dim(a) - dim(b) || a.relaxed!.length - b.relaxed!.length || a.diff! - b.diff! || (a.v.product.id < b.v.product.id ? -1 : 1));
    scored.push(...otherForm);
  }
  const tie = (a: Scored, b: Scored) => {
    if (input.mode === "cheaper") return a.diff! - b.diff!;
    if (input.mode === "larger") return a.ratio! - b.ratio!; // closest bigger pack first
    if (input.mode === "smaller") return b.ratio! - a.ratio!; // closest smaller pack first
    return 0;
  };
  if (!(input.mode === "cheaper" && scored.some((x) => x.relaxed))) scored.sort((a, b) => b.score - a.score || tie(a, b) || a.v.product.editorialRank - b.v.product.editorialRank || (a.v.product.id < b.v.product.id ? -1 : 1));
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
    if (x.unitDiff) facts.push({ kind: "total", ref: `unit_difference:${x.v.product.id}`, cents: x.unitDiff.cents, label: "difference" });
    results.push({
      ...productDto(x.v.product),
      offer: dto,
      similarity: { shared_words: x.words, shared_categories: x.cats, score: x.score, same_kind: x.sameKind },
      difference: x.diff === null ? null : { cents: x.diff, per: x.per },
      differences: differences(refFacts, x.facts),
      size_ratio: x.ratio === null ? null : Math.round(x.ratio * 100) / 100,
      ...(x.relaxed ? { relaxed: x.relaxed, unit_difference: x.unitDiff ?? null } : {}),
      ...archiveMark(x.v),
    });
  }
  const data: AlternativesData = {
    reference: { ...productDto(ref), offer: refOffer, facts: refFacts, ...archiveMark(refView) },
    mode: input.mode,
    basis: `${DIET_MODES.has(input.mode) ? DIET_BASIS[input.mode as Diet] + "; " : ""}price compared per ${basis}`,
    results,
  };
  const catalogs = [...page.map((x) => x.v.catalog.id), ...(refView ? [refView.catalog.id] : [])];
  return ok(ctx, catalogs, data, facts, [ref.id, ...page.map((x) => x.v.product.id)], [...(refView ? [refView.offer.id] : []), ...page.map((x) => x.v.offer.id)]);
}

export const findAlternativesSpec = {
  name: "find_alternatives" as const,
  description:
    "Alternatives to a product among offers valid today — in archive mode (no catalog valid today) among the offers of the latest expired catalogs, every such row archived: true (a past price; never say it is valid now). Same specific category or shared name words, other identity; never just the same department. mode: cheaper (lower price per kg / l, else per pack; same form and same zero / alcohol-free / lactose-free variants only; when no same-form product is cheaper, other forms come back with relaxed[] — say so, never as a like-for-like swap), similar, larger / smaller (pack size), same_line (same brand / line), lactose_free / vegan / vegetarian / gluten_free. Each result carries differences[] vs the reference (kind, brand, pack size, fat %, variants, diet, form) and size_ratio: mention material differences. The reference offer may be expired and is then marked. Up to 5 results. Empty results = none found.",
  inputSchema,
  zod,
  run,
};

export const createFindAlternatives = (repo?: CatalogRepository) => defineTool(findAlternativesSpec, repo);
