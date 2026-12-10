/**
 * Deterministic recommendation ranking over the CURRENT catalog offers (no model calls, no randomness).
 *
 * Order of authority: an explicit request in the context > explicit user settings > inferred interests >
 * discount value > editorial order. Guarantees:
 * - only offers in phase "current" (never expired/retained or upcoming offers shown as current);
 * - rejected products and explicitly disliked categories/brands are excluded unless explicitly requested;
 * - a brand preference never hides a cheaper comparable product of the same category (one is added);
 * - diversity (at most 2 per primary category and per brand) and at least one exploration slot per 6;
 * - novelty: products the user already saved, liked or accepted are not recommended again unless requested
 *   (they are used only as a last resort to fill a short list);
 * - a liked brand counts fully only inside the user's liked categories; a stated diet is a hard filter
 *   plus a small tie-break, never an interest on its own when other interests exist;
 * - the exploration slot prefers categories related to the user's interests over unrelated bargains;
 * - every reason text is derived from facts that were checked (profile evidence, saved list, offer data).
 * No stock or purchase claims are ever made.
 */
import { activeProducts } from "@/lib/activeCatalog";
import { catalogs, getCatalog, getPrimaryOffer, getProduct, hasPrintedNewBadge, leafletShortTitle, products } from "@/lib/catalog";
import { offerPhase, isUserFacingCatalog } from "@/lib/catalogRetention";
import { referenceDate } from "@/lib/promoCalendar";
import { areCategoriesRelated } from "@/lib/recommendations";
import type { Offer, Product } from "@/lib/types";
import { compatibleWithDiets, printedDietLabelDiet } from "./diet";
import { CONFIDENT, confidence, isActivePref, isExpired, isLongTerm } from "./learn";
import { reasonText, type ReasonCode } from "./reasons";
import type { Pref, Profile } from "./schema";

export type RecSurface = "home" | "collection" | "discounts" | "new_catalogs" | "chat";

export type RecContext = {
  surface?: RecSurface;
  /** Product ids currently in Moj katalog (sent by the client per request; never stored by personalization). */
  savedProductIds?: string[];
  excludeIds?: string[];
  /** Default 6, max 12. */
  limit?: number;
  /** An explicit request (chat/search). Overrides personalization and exclusions for the matching products. */
  request?: { categories?: string[]; brands?: string[]; productIds?: string[] };
  /** Restrict to these catalogs (e.g. the catalog being viewed). */
  catalogIds?: string[];
  now?: Date;
  /** From Lead 4's getPreferredStoreId (read only); null when unknown. */
  preferredStoreId?: string | null;
};

export type RecItem = {
  productId: string;
  offerId: string;
  reasonCode: ReasonCode;
  reasonText: string;
  /** True when the item was chosen because of the user's profile or request (false = editorial/discount/exploration). */
  personalized: boolean;
};

export const DEFAULT_LIMIT = 6;
export const MAX_LIMIT = 12;
export const MAX_PER_CATEGORY = 2;
export const MAX_PER_BRAND = 2;
/** A catalog counts as "new" for this many days after its publication date. */
export const NEW_CATALOG_DAYS = 7;
const DISCOUNTS_MIN_PERCENT = 10;

export const RANK_WEIGHTS = {
  request: 10,
  /** Extra for a product named in the request (beats products that only match a requested category). */
  requestedProduct: 5,
  explicitCategory: 4,
  longTermCategory: 3,
  temporaryCategory: 1.5,
  relatedCategory: 0.75,
  brand: 2,
  variant: 1,
  packSize: 0.5,
  /** Tie-break only: a stated diet is enforced as a hard filter, the printed claim merely breaks ties. */
  dietary: 0.5,
  /** Factor for a liked brand on a product outside every liked category (brand loyalty is category specific). */
  brandOutOfScope: 0.25,
  /** Factor for a liked category that is only a secondary category of the product. */
  secondaryCategory: 0.5,
  discount: 2,
  isNew: 0.5,
  restricted: -0.5,
} as const;

/** Label of a stated diet. Shown only when the product's own printed data states exactly that diet (see printedDietClaim). */
const DIETARY_LABELS: Record<string, string> = {
  "brez-glutena": "brez glutena",
  "brez-laktoze": "brez laktoze",
  vegetarijansko: "vegetarijansko",
  vegansko: "vegansko",
};

// ------------------------------------------------------------------ helpers

type Candidate = { product: Product; offer: Offer };

function currentCandidates(now: Date, catalogIds?: string[]): Candidate[] {
  const scope = catalogIds?.length ? new Set(catalogIds) : null;
  const out: Candidate[] = [];
  // activeProducts keeps one card per article; scoped requests read the catalog's own products instead.
  const pool = scope ? products.filter((p) => scope.has(getPrimaryOffer(p.id)?.catalogId ?? "")) : activeProducts(now);
  for (const product of pool) {
    const offer = getPrimaryOffer(product.id);
    if (!offer || !isUserFacingCatalog(offer.catalogId)) continue;
    if (offerPhase(offer, now) !== "current") continue;
    out.push({ product, offer });
  }
  return out;
}

/** Price per base unit (g, ml or piece) when it can be derived from printed data; null otherwise. */
export function comparablePrice(p: Product, o: Offer): { perUnit: number; unit: string } | null {
  if (o.unitPrice) return { perUnit: o.unitPrice.cents / 1000, unit: o.unitPrice.per === "kg" ? "g" : "ml" };
  if (o.priceUnit === "kg") return { perUnit: o.priceCents / 1000, unit: "g" };
  if (o.priceUnit === "100g") return { perUnit: o.priceCents / 100, unit: "g" };
  if (o.priceUnit === "kos") return { perUnit: o.priceCents, unit: "kos" };
  const q = p.quantity;
  if (!q || q.amount <= 0) return null;
  const factor = q.unit === "kg" || q.unit === "l" ? 1000 : 1;
  const unit = q.unit === "kg" || q.unit === "g" ? "g" : q.unit === "l" || q.unit === "ml" ? "ml" : "kos";
  return { perUnit: o.priceCents / (q.amount * factor), unit };
}

function catalogTitle(catalogId: string): string {
  const c = getCatalog(catalogId);
  return c ? leafletShortTitle(c) : "";
}

const pct = (o: Offer) => o.discountPercent ?? 0;

/** Read model of the active preferences used for ranking. */
type ProfileView = {
  catLike: Map<string, Pref>;
  catDislike: Set<string>;
  brandLike: Map<string, Pref>;
  brandDislike: Set<string>;
  variant: Map<string, Pref>;
  packSize: Map<string, Pref>;
  products: Map<string, Pref>;
  useful: Map<string, Pref>;
  rejected: Set<string>;
  /** Identity keys of products the profile holds as saved/liked/compared/accepted (decayed or not): not novel. */
  known: Set<string>;
  dietary: string[];
  priceSensitivity: string | null;
  /** -0.5 ("ne") .. 1 (explicit "da"). */
  discountInterest: number;
  hasSignal: boolean;
};

function viewOf(profile: Profile | null, now: Date): ProfileView | null {
  if (!profile || !profile.enabled) return null;
  const v: ProfileView = {
    catLike: new Map(),
    catDislike: new Set(),
    brandLike: new Map(),
    brandDislike: new Set(),
    variant: new Map(),
    packSize: new Map(),
    products: new Map(),
    useful: new Map(),
    rejected: new Set(),
    known: new Set(),
    dietary: [],
    priceSensitivity: null,
    discountInterest: 0,
    hasSignal: false,
  };
  for (const p of Object.values(profile.prefs)) {
    if ((p.kind === "product" || p.kind === "useful") && p.polarity === "like" && !isExpired(p, now)) v.known.add(p.value);
    if (!isActivePref(p, now)) continue;
    const like = p.polarity === "like";
    switch (p.kind) {
      case "category":
        if (like) v.catLike.set(p.value, p);
        else v.catDislike.add(p.value);
        break;
      case "brand":
        if (like) v.brandLike.set(p.value, p);
        else v.brandDislike.add(p.value);
        break;
      case "variant":
        v.variant.set(p.value, p);
        break;
      case "packSize":
        v.packSize.set(p.value, p);
        break;
      case "product":
        v.products.set(p.value, p);
        break;
      case "useful":
        v.useful.set(p.value, p);
        break;
      case "rejected":
        v.rejected.add(p.value);
        break;
      case "dietary":
        v.dietary.push(p.value);
        break;
      case "priceSensitivity":
        v.priceSensitivity = p.value;
        break;
      case "discountInterest":
        v.discountInterest = p.value === "ne" ? -0.5 : p.source === "explicit" ? 1 : confidence(p, now);
        break;
    }
  }
  v.hasSignal = v.catLike.size + v.brandLike.size + v.variant.size + v.dietary.length > 0;
  return v;
}

// ------------------------------------------------------------------ scoring

type Scored = Candidate & {
  score: number;
  personal: number;
  /** Part of `personal` that only comes from a category related to a liked one (adjacent discovery). */
  related: number;
  brandBoost: number;
  requested: boolean;
  reason: { code: ReasonCode; args: Parameters<typeof reasonText>[1]; strength: number };
};

const REASON_RANK: ReasonCode[] = [
  "explicit_request",
  "saved_now_discounted",
  "back_in_catalog",
  "explicit_preference",
  "frequent_search_category",
  "saved_category",
  "preferred_brand_new",
  "preferred_brand",
  "recent_interest",
  "cheaper_alternative",
  "discount",
  "new_in_catalog",
  "related_saved",
  "editorial",
  "exploration",
];

function categoryReason(cat: string, pref: Pref, savedCats: Set<string>, now: Date): { code: ReasonCode; args: { category: string } } | null {
  const conf = confidence(pref, now);
  if (pref.source === "explicit") return { code: "explicit_preference", args: { category: cat } };
  const searchy = pref.sourceTypes.some((t) => t === "search" || t === "chat_request" || t === "category_browse");
  if (searchy && isLongTerm(pref) && pref.count >= 3 && conf >= CONFIDENT) return { code: "frequent_search_category", args: { category: cat } };
  // "Ker imaš v Mojem katalogu …" only when an item of that category is in Moj katalog right now.
  if (savedCats.has(cat)) return { code: "saved_category", args: { category: cat } };
  if (conf >= CONFIDENT * 0.6) return { code: "recent_interest", args: { category: cat } };
  return null;
}

function scoreCandidate(c: Candidate, v: ProfileView | null, ctx: Required<Pick<RecContext, "request">> & { now: Date; savedCats: Set<string> }): Scored {
  const { product: p, offer: o } = c;
  const { now } = ctx;
  let personal = 0;
  let related = 0;
  let brandBoost = 0;
  let best: Scored["reason"] = { code: "editorial", args: {}, strength: 0 };
  const consider = (code: ReasonCode, args: Scored["reason"]["args"], strength: number) => {
    if (strength > best.strength || (strength === best.strength && REASON_RANK.indexOf(code) < REASON_RANK.indexOf(best.code))) best = { code, args, strength };
  };

  const req = ctx.request;
  const namedProduct = !!req.productIds?.includes(p.id);
  const requested =
    namedProduct ||
    !!req.categories?.some((cat) => p.categories.includes(cat)) ||
    (!!p.brand && !!req.brands?.some((b) => b.toLocaleLowerCase("sl") === p.brand!.toLocaleLowerCase("sl")));
  if (requested) {
    personal += RANK_WEIGHTS.request + (namedProduct ? RANK_WEIGHTS.requestedProduct : 0);
    consider("explicit_request", {}, 100);
  }

  if (v) {
    const [primary] = p.categories;
    let relatedDone = false;
    p.categories.forEach((cat, i) => {
      const pref = v.catLike.get(cat);
      const factor = i === 0 ? 1 : RANK_WEIGHTS.secondaryCategory;
      if (pref) {
        const conf = confidence(pref, now);
        const w =
          pref.source === "explicit"
            ? RANK_WEIGHTS.explicitCategory
            : (isLongTerm(pref) ? RANK_WEIGHTS.longTermCategory : RANK_WEIGHTS.temporaryCategory) * conf;
        personal += w * factor;
        const r = categoryReason(cat, pref, ctx.savedCats, now);
        if (r) consider(r.code, r.args, w * factor);
      }
    });
    if (primary && !v.catLike.has(primary)) {
      for (const [cat, pref] of v.catLike) {
        if (relatedDone || !areCategoriesRelated(cat, primary)) continue;
        related = RANK_WEIGHTS.relatedCategory * confidence(pref, now);
        personal += related;
        relatedDone = true;
      }
    }
    if (p.brand) {
      const bp = v.brandLike.get(p.brand);
      if (bp) {
        const conf = confidence(bp, now);
        const inScope = v.catLike.size === 0 || p.categories.some((cat) => v.catLike.has(cat));
        brandBoost = RANK_WEIGHTS.brand * conf * (inScope ? 1 : RANK_WEIGHTS.brandOutOfScope);
        personal += brandBoost;
        if (bp.source === "explicit") consider("explicit_preference", { brand: p.brand }, brandBoost);
        else if (bp.sourceTypes.some((t) => t === "save" || t === "like") && bp.count >= 2 && conf >= CONFIDENT) consider("preferred_brand", { brand: p.brand }, brandBoost);
      }
      const vp = p.line ? v.variant.get(`${p.brand}|${p.line}`) : undefined;
      if (vp) personal += RANK_WEIGHTS.variant * confidence(vp, now);
    }
    const pk = primary ? v.packSize.get(`${primary}|${p.packSize}`) : undefined;
    if (pk) personal += RANK_WEIGHTS.packSize * confidence(pk, now);
    // One dietary reason at most, naming the most specific diet the user stated that the product itself prints.
    const printedDiet = printedDietLabelDiet(p, v.dietary);
    if (printedDiet) {
      personal += RANK_WEIGHTS.dietary;
      consider("explicit_preference", { text: DIETARY_LABELS[printedDiet] }, RANK_WEIGHTS.dietary);
    }
    if (v.priceSensitivity === "varcno" && p.line && /budget/i.test(p.line)) personal += 0.5;
    if (v.priceSensitivity === "kakovost" && /premium/i.test(`${p.brand ?? ""} ${p.line ?? ""}`)) personal += 0.5;
  }

  const discountFactor = 1 + (v ? Math.max(v.discountInterest, v.priceSensitivity === "varcno" ? 0.5 : 0) : 0);
  const discount = (pct(o) / 100) * RANK_WEIGHTS.discount * discountFactor;
  if (pct(o) > 0) consider("discount", { percent: pct(o) }, discount * 0.9);
  let score = personal + discount;
  if (hasPrintedNewBadge(p)) score += RANK_WEIGHTS.isNew;
  if (o.availability?.restricted) score += RANK_WEIGHTS.restricted;
  return { ...c, score, personal, related, brandBoost, requested, reason: best };
}

/** Score breakdown of one product for a profile (tests and diagnostics; no side effects, nothing stored). */
export function scoreProduct(profile: Profile | null, productId: string, now: Date, request: RecContext["request"] = {}) {
  const product = getProduct(productId);
  const offer = product ? getPrimaryOffer(product.id) : undefined;
  if (!product || !offer) return null;
  const s = scoreCandidate({ product, offer }, viewOf(profile, now), { request, now, savedCats: new Set() });
  return { score: s.score, personal: s.personal, related: s.related, brandBoost: s.brandBoost, reasonCode: s.reason.code };
}

const compareScored = (a: Scored, b: Scored) => b.score - a.score || a.product.editorialRank - b.product.editorialRank || a.product.id.localeCompare(b.product.id);

// ------------------------------------------------------------------ selection

function toItem(s: Scored, override?: { code: ReasonCode; args?: Parameters<typeof reasonText>[1] }): RecItem {
  const code = override?.code ?? s.reason.code;
  const args = override?.args ?? s.reason.args;
  const personalized = !["discount", "editorial", "exploration", "new_in_catalog", "cheaper_alternative"].includes(code);
  return { productId: s.product.id, offerId: s.offer.id, reasonCode: code, reasonText: reasonText(code, args), personalized };
}

function diversifiedPick(pool: Scored[], limit: number, taken: Set<string>, perCat: Map<string, number>, perBrand: Map<string, number>): Scored[] {
  const out: Scored[] = [];
  for (const s of pool) {
    if (out.length >= limit) break;
    if (taken.has(s.product.identityKey)) continue;
    const cat = s.product.categories[0] ?? "";
    const brand = s.product.brand ?? "";
    // Explicitly requested products are not capped (the user asked for them).
    if (!s.requested && (perCat.get(cat) ?? 0) >= MAX_PER_CATEGORY) continue;
    if (!s.requested && brand && (perBrand.get(brand) ?? 0) >= MAX_PER_BRAND) continue;
    out.push(s);
    taken.add(s.product.identityKey);
    perCat.set(cat, (perCat.get(cat) ?? 0) + 1);
    if (brand) perBrand.set(brand, (perBrand.get(brand) ?? 0) + 1);
  }
  return out;
}

/** For brand-boosted picks: the cheapest comparable product of the same primary category from another brand. */
function cheaperAlternative(s: Scored, pool: Scored[], taken: Set<string>, brandFull: (brand: string) => boolean): Scored | null {
  const mine = comparablePrice(s.product, s.offer);
  const cat = s.product.categories[0];
  if (!mine || !cat) return null;
  let best: { s: Scored; per: number } | null = null;
  for (const c of pool) {
    if (taken.has(c.product.identityKey) || c.product.brand === s.product.brand || c.product.categories[0] !== cat) continue;
    if (c.product.brand && brandFull(c.product.brand)) continue;
    const cp = comparablePrice(c.product, c.offer);
    if (!cp || cp.unit !== mine.unit || cp.perUnit >= mine.perUnit) continue;
    if (!best || cp.perUnit < best.per) best = { s: c, per: cp.perUnit };
  }
  return best?.s ?? null;
}

// ------------------------------------------------------------------ entry points

export function rankRecommendations(profile: Profile | null, ctx: RecContext = {}): RecItem[] {
  const now = ctx.now ?? new Date();
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(ctx.limit ?? DEFAULT_LIMIT)));
  const surface = ctx.surface ?? "home";
  const v = viewOf(profile, now);
  const request = ctx.request ?? {};
  // Saved items are only used when personalization is on (off = no personalized retrieval at all).
  const savedIds = v ? (ctx.savedProductIds ?? []) : [];
  const saved = savedIds.map((id) => getProduct(id)).filter((p): p is Product => !!p);
  const savedKeys = new Set(saved.map((p) => p.identityKey));
  const savedCats = new Set(saved.map((p) => p.categories[0]).filter(Boolean));

  if (surface === "new_catalogs") return newCatalogRecommendations(v, { ...ctx, now, limit, saved });

  const exclude = new Set(ctx.excludeIds ?? []);
  const requestedIds = new Set(request.productIds ?? []);
  // Novelty: articles the profile already holds as liked/saved/accepted products (identity keys).
  const known = v?.known ?? new Set<string>();
  let candidates = currentCandidates(now, ctx.catalogIds).filter(({ product: p }) => {
    if (exclude.has(p.id) || savedKeys.has(p.identityKey)) return false;
    // F2: a stated diet is a hard filter, even over an explicit request (fail closed, see ./diet).
    if (v && !compatibleWithDiets(p, v.dietary)) return false;
    if (requestedIds.has(p.id)) return true;
    if (v?.rejected.has(p.identityKey)) return false;
    const reqCat = request.categories?.some((c) => p.categories.includes(c));
    const reqBrand = !!p.brand && !!request.brands?.includes(p.brand);
    if (v && !reqCat && p.categories.some((c) => v.catDislike.has(c))) return false;
    if (v && !reqBrand && p.brand && v.brandDislike.has(p.brand)) return false;
    return true;
  });
  if (surface === "discounts") candidates = candidates.filter((c) => pct(c.offer) >= DISCOUNTS_MIN_PERCENT);

  const allScored = candidates.map((c) => scoreCandidate(c, v, { request, now, savedCats })).sort(compareScored);
  const isKnown = (s: Scored) => !s.requested && known.has(s.product.identityKey);
  const scored = allScored.filter((s) => !isKnown(s));
  const knownScored = allScored.filter(isKnown);
  // Core = interest the profile or request holds directly; related-only items feed the exploration slot.
  const personalizedPool = scored.filter((s) => s.personal - s.related > 0);
  const adjacentPool = scored.filter((s) => s.personal - s.related <= 0 && s.related > 0);
  const taken = new Set(savedKeys);
  const perCat = new Map<string, number>();
  const perBrand = new Map<string, number>();
  const exploreSlots = personalizedPool.length > 0 ? Math.max(1, Math.floor(limit / 6)) : 0;

  const personalSlots = limit - exploreSlots;
  const picks = diversifiedPick(personalizedPool, personalSlots, new Set(taken), new Map(), new Map());

  // A brand preference never hides a cheaper comparable product of the same category: one cheaper product of
  // another brand is placed right after the brand-boosted pick. To keep the diversity caps and the exploration
  // slot, it replaces the weakest other pick of that category (or the weakest pick overall when slots are full).
  const altFor = new Map<Scored, Scored>();
  const catCount = (cat: string) => picks.filter((x) => x.product.categories[0] === cat).length + [...altFor.values()].filter((x) => x.product.categories[0] === cat).length;
  const brandCount = (brand: string) => [...picks, ...altFor.values()].filter((x) => x.product.brand === brand).length;
  const pickKeys = () => new Set([...savedKeys, ...picks.map((x) => x.product.identityKey), ...[...altFor.values()].map((x) => x.product.identityKey)]);
  const dropWeakest = (keep: (x: Scored) => boolean): boolean => {
    for (let i = picks.length - 1; i >= 0; i--) {
      const x = picks[i];
      if (x.requested || altFor.has(x) || !keep(x)) continue;
      picks.splice(i, 1);
      return true;
    }
    return false;
  };
  for (const s of [...picks]) {
    if (altFor.size >= 2 || s.brandBoost <= 0 || s.requested || !picks.includes(s)) continue;
    const cat = s.product.categories[0] ?? "";
    if ([...altFor.values()].some((a) => a.product.categories[0] === cat)) continue;
    const alt = cheaperAlternative(s, scored, pickKeys(), (b) => brandCount(b) >= MAX_PER_BRAND);
    if (!alt) continue;
    if (catCount(cat) >= MAX_PER_CATEGORY && !dropWeakest((x) => x !== s && x.product.categories[0] === cat)) continue;
    if (picks.length + altFor.size >= personalSlots && !dropWeakest((x) => x !== s)) continue;
    altFor.set(s, alt);
  }
  const items: RecItem[] = [];
  for (const s of picks) {
    items.push(toItem(s));
    const alt = altFor.get(s);
    if (alt) items.push(toItem(alt, { code: "cheaper_alternative" }));
  }
  for (const s of [...picks, ...altFor.values()]) {
    taken.add(s.product.identityKey);
    const cat = s.product.categories[0] ?? "";
    perCat.set(cat, (perCat.get(cat) ?? 0) + 1);
    if (s.product.brand) perBrand.set(s.product.brand, (perBrand.get(s.product.brand) ?? 0) + 1);
  }

  // Exploration and cold-start fill: first categories related to the user's interests (adjacent discovery), then
  // the best current value outside the liked categories, then editorial order. Never labelled as personal.
  const liked = v ? new Set(v.catLike.keys()) : new Set<string>();
  const fillPool = scored.filter((s) => s.personal <= 0);
  const explorePool = fillPool.filter((s) => !s.product.categories.some((c) => liked.has(c)));
  const fill = diversifiedPick([...adjacentPool, ...(explorePool.length ? explorePool : fillPool)], limit - items.length, taken, perCat, perBrand);
  const isPersonalized = personalizedPool.length > 0;
  for (const s of fill) {
    const code: ReasonCode = pct(s.offer) > 0 ? "discount" : isPersonalized ? "exploration" : "editorial";
    items.push(toItem(s, { code, args: { percent: pct(s.offer) } }));
  }
  if (items.length < limit) {
    // Relax diversity caps rather than return a short list; already-known products come last.
    for (const s of [...adjacentPool, ...fillPool, ...knownScored]) {
      if (items.length >= limit) break;
      if (taken.has(s.product.identityKey)) continue;
      taken.add(s.product.identityKey);
      items.push(toItem(s, { code: pct(s.offer) > 0 ? "discount" : "editorial", args: { percent: pct(s.offer) } }));
    }
  }
  return items.slice(0, limit);
}

/** Catalogs published within NEW_CATALOG_DAYS of the reference day (or the requested scope). */
export function newCatalogIds(now: Date, scope?: string[]): string[] {
  if (scope?.length) return scope.filter((id) => !!getCatalog(id));
  const today = Date.parse(`${referenceDate(now)}T00:00:00Z`);
  return catalogs
    .filter((c) => isUserFacingCatalog(c.id))
    .filter((c) => {
      const pub = Date.parse(`${c.publishedDate}T00:00:00Z`);
      return pub <= today && today - pub < NEW_CATALOG_DAYS * 86_400_000;
    })
    .map((c) => c.id);
}

function newCatalogRecommendations(
  v: ProfileView | null,
  ctx: RecContext & { now: Date; limit: number; saved: Product[] },
): RecItem[] {
  const { now, limit } = ctx;
  const ids = newCatalogIds(now, ctx.catalogIds);
  const exclude = new Set(ctx.excludeIds ?? []);
  const savedIdSet = new Set(ctx.saved.map((p) => p.id));
  const pool = currentCandidates(now, ids).filter(
    ({ product: p }) => !exclude.has(p.id) && !v?.rejected.has(p.identityKey) && (!v || compatibleWithDiets(p, v.dietary)),
  );
  const out: RecItem[] = [];
  const taken = new Set<string>();
  const push = (c: Candidate, code: ReasonCode, args: Parameters<typeof reasonText>[1], personalized: boolean) => {
    if (out.length >= limit || taken.has(c.product.identityKey)) return;
    taken.add(c.product.identityKey);
    out.push({ productId: c.product.id, offerId: c.offer.id, reasonCode: code, reasonText: reasonText(code, args), personalized });
  };

  if (v) {
    // 1. A saved article appears discounted in a new catalog (the saved offer itself is from an older catalog).
    const savedByIdentity = new Map(ctx.saved.map((p) => [p.identityKey, p]));
    for (const c of pool) {
      const s = savedByIdentity.get(c.product.identityKey);
      if (!s || savedIdSet.has(c.product.id) || pct(c.offer) <= 0) continue;
      const before = getPrimaryOffer(s.id);
      if (before && pct(before) >= pct(c.offer)) continue;
      push(c, "saved_now_discounted", { percent: pct(c.offer) }, true);
    }
    // 2. A saved product, or one the user showed interest in, returns after being unavailable.
    for (const c of pool) {
      if (savedIdSet.has(c.product.id)) continue;
      const pref = v.useful.get(c.product.identityKey) ?? v.products.get(c.product.identityKey);
      const ref = savedByIdentity.get(c.product.identityKey)?.id ?? pref?.ref;
      if (!ref || ref === c.product.id) continue;
      const prevOffer = getPrimaryOffer(ref);
      if (prevOffer && offerPhase(prevOffer, now) === "current") continue;
      push(c, "back_in_catalog", { catalogTitle: catalogTitle(c.offer.catalogId) }, true);
    }
    // 3. A preferred brand / category appears in the new catalog.
    const savedCats = new Set(ctx.saved.map((p) => p.categories[0]).filter(Boolean));
    const scored = pool
      .filter(({ product: p }) => !savedIdSet.has(p.id) && !p.categories.some((c) => v.catDislike.has(c)) && !(p.brand && v.brandDislike.has(p.brand)))
      .map((c) => scoreCandidate(c, v, { request: ctx.request ?? {}, now, savedCats }))
      .filter((s) => s.personal > 0)
      .sort(compareScored);
    const perCat = new Map<string, number>();
    const perBrand = new Map<string, number>();
    for (const s of diversifiedPick(scored, limit, new Set(taken), perCat, perBrand)) {
      const bp = s.product.brand ? v.brandLike.get(s.product.brand) : undefined;
      if (bp && (bp.source === "explicit" || confidence(bp, now) >= CONFIDENT) && s.reason.code !== "explicit_request") {
        push(s, "preferred_brand_new", { catalogTitle: catalogTitle(s.offer.catalogId), brand: s.product.brand! }, true);
      } else if (s.reason.code !== "editorial" && s.reason.code !== "discount") {
        push(s, s.reason.code, s.reason.args, true);
      }
    }
  }
  // Cold start / fill: printed "NOVO" first, then the best discounts of the new catalogs, editorial order.
  const fill = [...pool].sort((a, b) => Number(hasPrintedNewBadge(b.product)) - Number(hasPrintedNewBadge(a.product)) || pct(b.offer) - pct(a.offer) || a.product.editorialRank - b.product.editorialRank);
  const perCat = new Map<string, number>();
  for (const c of fill) {
    if (out.length >= limit) break;
    const cat = c.product.categories[0] ?? "";
    if ((perCat.get(cat) ?? 0) >= MAX_PER_CATEGORY) continue;
    if (savedIdSet.has(c.product.id)) continue;
    perCat.set(cat, (perCat.get(cat) ?? 0) + 1);
    push(c, "new_in_catalog", { catalogTitle: catalogTitle(c.offer.catalogId) }, false);
  }
  return out;
}
