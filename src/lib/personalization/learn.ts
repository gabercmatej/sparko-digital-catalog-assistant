/**
 * Deterministic preference learning. Pure functions over a Profile: no I/O, no model calls, no randomness.
 *
 * - Every event is idempotent by `eventId` (a bounded ring of recent ids).
 * - Product facts (category, brand, line, pack size, discount) are always resolved from the catalog on the
 *   server, never trusted from the client.
 * - Evidence decays (half-life HALF_LIFE_DAYS); a preference is "temporary" until it has support on two distinct
 *   days, and temporary preferences expire TEMP_TTL_DAYS after they were last seen.
 * - One interaction stays below CONFIDENT (one query never defines a user).
 */
import { getPrimaryOffer, getProduct, products } from "@/lib/catalog";
import { referenceDate } from "@/lib/promoCalendar";
import type { Product } from "@/lib/types";
import { isInferableCategory, isSensitiveProduct } from "./policy";
import { prefKey, type Pref, type PrefKind, type Profile, type ShoppingEvent, type SignalType, type StatedPreference } from "./schema";

export const SIGNAL_WEIGHTS: Record<Exclude<SignalType, "dislike" | "rec_rejected" | "stated_preference">, number> = {
  save: 3,
  unsave: -1.5,
  like: 4,
  view: 0.5,
  compare: 1,
  chat_request: 1.5,
  search: 1,
  category_browse: 1,
  rec_accepted: 2,
};
/** Facet multipliers applied to a product interaction's weight. */
export const FACET_FACTORS = { primaryCategory: 1, secondaryCategory: 0.3, brand: 0.8, variant: 0.6, packSize: 0.4 } as const;
/** Signals whose same-day repeats are damped (1/(1+n)). */
const DAMPED: ReadonlySet<SignalType> = new Set(["view", "search", "category_browse", "chat_request", "compare"]);

export const HALF_LIFE_DAYS = 21;
export const TEMP_TTL_DAYS = 7;
export const LONG_TTL_DAYS = 120;
export const REJECT_TTL_DAYS = 30;
export const DISLIKE_TTL_DAYS = 180;
/** Confidence at or above which an inferred preference may be stated as an interest (reasons, chat hints). */
export const CONFIDENT = 0.5;
/** Confidence scale: conf = score / (score + CONF_K). One save (3) → 0.43; two saves → 0.6. */
const CONF_K = 4;
const MIN_SCORE = 0.2;
export const SEEN_RING = 128;
export const DAILY_EVENT_CAP = 500;
export const PREF_CAPS: Record<PrefKind, number> = {
  category: 40,
  brand: 30,
  variant: 30,
  packSize: 30,
  product: 40,
  rejected: 40,
  useful: 30,
  dietary: 4,
  priceSensitivity: 1,
  discountInterest: 1,
};
/** Discount at which a save/like also counts as interest in discounts. */
const DISCOUNT_INTEREST_MIN = 20;

const DAY_MS = 86_400_000;
const addDays = (now: Date, days: number) => new Date(now.getTime() + days * DAY_MS).toISOString();

// ------------------------------------------------------------------ derived values

/** Evidence weight at `now` after time decay (explicit preferences do not decay). */
export function decayedScore(p: Pref, now: Date): number {
  if (p.source === "explicit") return p.score;
  const ageDays = Math.max(0, (now.getTime() - Date.parse(p.updatedAt)) / DAY_MS);
  return p.score * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

/** 0..1; explicit preferences are 1. */
export function confidence(p: Pref, now: Date): number {
  if (p.source === "explicit") return 1;
  const s = decayedScore(p, now);
  return s <= 0 ? 0 : Math.round((s / (s + CONF_K)) * 1000) / 1000;
}

export const isLongTerm = (p: Pref) => p.source === "explicit" || (p.days.length >= 2 && p.count >= 2);
export const isExpired = (p: Pref, now: Date) => p.expiresAt !== null && Date.parse(p.expiresAt) <= now.getTime();
export const isActivePref = (p: Pref, now: Date) => !isExpired(p, now) && (p.source === "explicit" || decayedScore(p, now) >= MIN_SCORE);

// ------------------------------------------------------------------ catalog vocabularies (for explicit settings)

let vocab: { categories: Set<string>; brands: Map<string, string> } | null = null;
function vocabulary() {
  if (!vocab) {
    const categories = new Set<string>();
    const brands = new Map<string, string>();
    for (const p of products) {
      for (const c of p.categories) categories.add(c);
      if (p.brand) brands.set(p.brand.toLocaleLowerCase("sl"), p.brand);
    }
    vocab = { categories, brands };
  }
  return vocab;
}
export const knownCategory = (slug: string) => vocabulary().categories.has(slug);
export const canonicalBrand = (b: string) => vocabulary().brands.get(b.trim().toLocaleLowerCase("sl")) ?? null;

// ------------------------------------------------------------------ pref mutation helpers

type Touch = { kind: PrefKind; value: string; weight: number; signal: SignalType; ref?: string };

function touchInferred(profile: Profile, t: Touch, now: Date, day: string): void {
  const key = prefKey(t.kind, t.value);
  const iso = now.toISOString();
  const cur = profile.prefs[key];
  if (t.weight < 0) {
    // Negative evidence only weakens an inferred preference; it never creates a dislike.
    if (!cur || cur.source === "explicit") return;
    cur.score = Math.max(0, Math.round((decayedScore(cur, now) + t.weight) * 1e4) / 1e4);
    cur.updatedAt = iso;
    if (cur.score < MIN_SCORE) delete profile.prefs[key];
    return;
  }
  if (cur?.source === "explicit") {
    // An explicit setting wins; inferred evidence only refreshes recency.
    cur.lastSeen = iso;
    return;
  }
  const p: Pref = cur ?? {
    kind: t.kind,
    value: t.value,
    source: "inferred",
    polarity: "like",
    sourceTypes: [],
    score: 0,
    count: 0,
    days: [],
    dayCount: 0,
    firstSeen: iso,
    lastSeen: iso,
    updatedAt: iso,
    expiresAt: null,
  };
  const sameDay = p.days[p.days.length - 1] === day;
  const damp = DAMPED.has(t.signal) && sameDay ? 1 / (1 + p.dayCount) : 1;
  p.score = Math.round((decayedScore(p, now) + t.weight * damp) * 1e4) / 1e4;
  p.count += 1;
  if (sameDay) p.dayCount += 1;
  else {
    p.days = [...p.days, day].slice(-3);
    p.dayCount = 1;
  }
  if (!p.sourceTypes.includes(t.signal)) p.sourceTypes = [...p.sourceTypes, t.signal].slice(-8);
  p.lastSeen = iso;
  p.updatedAt = iso;
  if (t.ref) p.ref = t.ref;
  p.expiresAt = addDays(now, isLongTerm(p) ? LONG_TTL_DAYS : TEMP_TTL_DAYS);
  profile.prefs[key] = p;
}

function setExplicit(
  profile: Profile,
  kind: PrefKind,
  value: string,
  polarity: "like" | "dislike",
  signal: SignalType,
  now: Date,
  day: string,
  opts: { expiresAt?: string | null; ref?: string } = {},
): void {
  const key = prefKey(kind, value);
  const iso = now.toISOString();
  const cur = profile.prefs[key];
  profile.prefs[key] = {
    kind,
    value,
    source: "explicit",
    polarity,
    sourceTypes: cur ? [...new Set([...cur.sourceTypes, signal])].slice(-8) : [signal],
    score: 1,
    count: (cur?.count ?? 0) + 1,
    days: cur?.days.includes(day) ? cur.days : [...(cur?.days ?? []), day].slice(-3),
    dayCount: 1,
    firstSeen: cur?.firstSeen ?? iso,
    lastSeen: iso,
    updatedAt: iso,
    expiresAt: opts.expiresAt ?? null,
    ...(opts.ref ? { ref: opts.ref } : {}),
  };
}

/** Facets learned from one product interaction (empty for sensitive products). */
function productTouches(p: Product, weight: number, signal: SignalType, rich: boolean): Touch[] {
  const out: Touch[] = [];
  const [primary, ...secondary] = p.categories;
  if (primary && isInferableCategory(primary)) out.push({ kind: "category", value: primary, weight: weight * FACET_FACTORS.primaryCategory, signal });
  for (const c of secondary.slice(0, 2)) {
    if (isInferableCategory(c)) out.push({ kind: "category", value: c, weight: weight * FACET_FACTORS.secondaryCategory, signal });
  }
  if (p.brand) out.push({ kind: "brand", value: p.brand, weight: weight * FACET_FACTORS.brand, signal });
  if (p.brand && p.line) out.push({ kind: "variant", value: `${p.brand}|${p.line}`, weight: weight * FACET_FACTORS.variant, signal });
  if (rich && primary && p.packSize) out.push({ kind: "packSize", value: `${primary}|${p.packSize}`, weight: weight * FACET_FACTORS.packSize, signal });
  if (rich || weight < 0) out.push({ kind: "product", value: p.identityKey, weight, signal, ref: p.id });
  return out;
}

// ------------------------------------------------------------------ apply

export type ApplyOutcome = "applied" | "duplicate" | "ignored" | "capped" | "disabled";

/**
 * Apply one event to the profile in place. Returns what happened; only "applied" changes preferences
 * (the idempotency ring and counters change for every outcome except "disabled").
 */
export function applyEvent(profile: Profile, event: ShoppingEvent, now: Date): ApplyOutcome {
  if (!profile.enabled) return "disabled";
  if (profile.seen.includes(event.eventId)) {
    profile.stats.duplicate += 1;
    return "duplicate";
  }
  const day = referenceDate(now);
  if (profile.daily.day !== day) profile.daily = { day, count: 0 };
  if (profile.daily.count >= DAILY_EVENT_CAP) {
    profile.stats.capped += 1;
    return "capped";
  }
  profile.daily.count += 1;
  profile.seen = [...profile.seen, event.eventId].slice(-SEEN_RING);
  const ok = applyFresh(profile, event, now, day);
  if (ok) profile.stats.applied += 1;
  else profile.stats.ignored += 1;
  profile.updatedAt = now.toISOString();
  return ok ? "applied" : "ignored";
}

function applyFresh(profile: Profile, e: ShoppingEvent, now: Date, day: string): boolean {
  switch (e.type) {
    case "save":
    case "like":
    case "rec_accepted":
    case "unsave":
    case "view": {
      const p = getProduct(e.productId);
      if (!p) return false;
      const weight = SIGNAL_WEIGHTS[e.type];
      if (e.type === "rec_accepted") setUseful(profile, p, now, day);
      if (isSensitiveProduct(p)) {
        profile.stats.sensitiveSkipped += 1;
        return true;
      }
      const rich = e.type !== "view";
      for (const t of productTouches(p, weight, e.type, rich)) touchInferred(profile, t, now, day);
      if (weight > 0 && rich) {
        const pct = getPrimaryOffer(p.id)?.discountPercent ?? null;
        if (pct !== null && pct >= DISCOUNT_INTEREST_MIN) touchInferred(profile, { kind: "discountInterest", value: "da", weight: 1, signal: e.type }, now, day);
      }
      return true;
    }
    case "dislike":
    case "rec_rejected": {
      const p = getProduct(e.productId);
      if (!p) return false;
      const ttl = e.type === "dislike" ? DISLIKE_TTL_DAYS : REJECT_TTL_DAYS;
      setExplicit(profile, "rejected", p.identityKey, "dislike", e.type, now, day, { expiresAt: addDays(now, ttl), ref: p.id });
      delete profile.prefs[prefKey("product", p.identityKey)];
      delete profile.prefs[prefKey("useful", p.identityKey)];
      if (e.type === "dislike" && p.brand && !isSensitiveProduct(p)) {
        touchInferred(profile, { kind: "brand", value: p.brand, weight: -1, signal: e.type }, now, day);
      }
      return true;
    }
    case "compare":
    case "chat_request":
    case "search": {
      const weight = SIGNAL_WEIGHTS[e.type];
      const productIds = e.type === "compare" ? e.productIds : (e.productIds ?? []);
      const resolved = productIds.map((id) => getProduct(id)).filter((p): p is Product => !!p);
      const categories = new Set<string>();
      // A request about several products teaches their shared/primary categories once, not once per product.
      for (const p of resolved) {
        if (isSensitiveProduct(p)) continue;
        if (p.categories[0]) categories.add(p.categories[0]);
      }
      if (e.type !== "compare") for (const c of e.categories ?? []) if (knownCategory(c)) categories.add(c);
      const sensitiveOnly = resolved.length > 0 && resolved.every(isSensitiveProduct);
      if (sensitiveOnly) profile.stats.sensitiveSkipped += 1;
      let touched = false;
      for (const c of categories) {
        if (!isInferableCategory(c)) continue;
        touchInferred(profile, { kind: "category", value: c, weight, signal: e.type }, now, day);
        touched = true;
      }
      // Brands only when every resolved product shares it (the request was about that brand).
      const brands = new Set(resolved.filter((p) => !isSensitiveProduct(p)).map((p) => p.brand));
      if (resolved.length > 0 && brands.size === 1) {
        const b = [...brands][0];
        if (b) touchInferred(profile, { kind: "brand", value: b, weight: weight * FACET_FACTORS.brand, signal: e.type }, now, day);
      }
      return touched || sensitiveOnly;
    }
    case "category_browse": {
      if (!knownCategory(e.category) || !isInferableCategory(e.category)) return false;
      touchInferred(profile, { kind: "category", value: e.category, weight: SIGNAL_WEIGHTS.category_browse, signal: e.type }, now, day);
      return true;
    }
    case "stated_preference":
      return applyStated(profile, e.preference, now, day);
  }
}

function setUseful(profile: Profile, p: Product, now: Date, day: string) {
  touchInferred(profile, { kind: "useful", value: p.identityKey, weight: SIGNAL_WEIGHTS.rec_accepted, signal: "rec_accepted", ref: p.id }, now, day);
}

/** Explicit user settings. Single-valued kinds replace their previous value. */
export function applyStated(profile: Profile, pref: StatedPreference, now: Date, day: string = referenceDate(now)): boolean {
  let value: string = pref.value;
  if (pref.kind === "category" && !knownCategory(value)) return false;
  if (pref.kind === "brand") {
    const b = canonicalBrand(value);
    if (!b) return false;
    value = b;
  }
  if (pref.kind === "priceSensitivity" || pref.kind === "discountInterest") {
    for (const [k, p] of Object.entries(profile.prefs)) if (p.kind === pref.kind) delete profile.prefs[k];
  }
  setExplicit(profile, pref.kind, value, pref.polarity, "stated_preference", now, day);
  return true;
}

// ------------------------------------------------------------------ maintenance

/** Drop expired/decayed preferences and enforce per-kind caps (keeps explicit first, then the strongest). */
export function prune(profile: Profile, now: Date): void {
  const byKind = new Map<PrefKind, [string, Pref][]>();
  for (const [k, p] of Object.entries(profile.prefs)) {
    if (!isActivePref(p, now)) {
      delete profile.prefs[k];
      continue;
    }
    const list = byKind.get(p.kind) ?? [];
    list.push([k, p]);
    byKind.set(p.kind, list);
  }
  for (const [kind, list] of byKind) {
    const cap = PREF_CAPS[kind];
    if (list.length <= cap) continue;
    list.sort(([, a], [, b]) => (a.source === b.source ? decayedScore(b, now) - decayedScore(a, now) : a.source === "explicit" ? -1 : 1));
    for (const [k] of list.slice(cap)) delete profile.prefs[k];
  }
}

/** Remove everything learned by inference (explicit settings stay). Used when the user turns learning off. */
export function clearInferred(profile: Profile): void {
  for (const [k, p] of Object.entries(profile.prefs)) if (p.source === "inferred") delete profile.prefs[k];
  profile.seen = [];
}

/**
 * Keep the serialized profile under `maxBytes`: shorten the idempotency ring, then evict the weakest inferred
 * preferences (explicit settings and rejections are never evicted). Returns the JSON that fits, or null.
 */
export function compactToFit(profile: Profile, now: Date, maxBytes: number): string | null {
  let json = JSON.stringify(profile);
  if (json.length <= maxBytes) return json;
  profile.seen = profile.seen.slice(-32);
  json = JSON.stringify(profile);
  const inferred = Object.entries(profile.prefs)
    .filter(([, p]) => p.source === "inferred")
    .sort(([, a], [, b]) => decayedScore(a, now) - decayedScore(b, now));
  while (json.length > maxBytes && inferred.length > 0) {
    // Evict in chunks proportional to the overflow (about 10 % of the remainder at a time).
    const n = Math.max(1, Math.ceil(inferred.length / 10));
    for (const [k] of inferred.splice(0, n)) delete profile.prefs[k];
    json = JSON.stringify(profile);
  }
  return json.length <= maxBytes ? json : null;
}
