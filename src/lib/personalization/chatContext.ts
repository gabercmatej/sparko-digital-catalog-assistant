/**
 * Compact personalization hints for the chat (Lead 5 decides whether and how to use them).
 *
 * Contract: hints may only re-order or break ties between products that already satisfy the user's message.
 * They never override an explicit request, never add a constraint the user did not state in the chat, and the
 * assistant never says "you always buy …" (saves are not purchases). Returns null when personalization is off
 * or nothing confident is known. Contains catalog vocabulary only (slugs, labels, brands, product ids).
 */
import { activeProducts } from "@/lib/activeCatalog";
import { productsWithIdentity } from "@/lib/catalog";
import { categoryLabel } from "@/lib/recommendations";
import { confidence, isActivePref, isLongTerm } from "./learn";
import type { Profile } from "./schema";

export type ChatPersonalizationHints = {
  v: 1;
  /** Strongest liked categories (explicit first). `term` is "long" (repeated over days) or "recent". */
  categories: { slug: string; label: string; confidence: number; source: "explicit" | "inferred"; term: "long" | "recent" }[];
  brands: { name: string; confidence: number; source: "explicit" | "inferred" }[];
  /** Explicitly disliked categories/brands: avoid unless the user asks for them. */
  dislikes: { categories: string[]; brands: string[] };
  /** Explicit user-entered dietary constraints (never inferred). */
  dietary: string[];
  priceSensitivity: string | null;
  discountInterest: "da" | "ne" | null;
  /** Current product ids of rejected articles: do not suggest unless explicitly requested. */
  rejectedProductIds: string[];
  preferredStoreId: string | null;
};

const MIN_CHAT_CONFIDENCE = 0.4;

export function chatHintsFromProfile(profile: Profile | null, now: Date, preferredStoreId: string | null): ChatPersonalizationHints | null {
  if (!profile || !profile.enabled) return null;
  const prefs = Object.values(profile.prefs).filter((p) => isActivePref(p, now));
  const rank = <T extends { source: string; confidence: number }>(a: T, b: T) =>
    (a.source === b.source ? 0 : a.source === "explicit" ? -1 : 1) || b.confidence - a.confidence;

  const categories = prefs
    .filter((p) => p.kind === "category" && p.polarity === "like")
    .map((p) => ({
      slug: p.value,
      label: categoryLabel(p.value),
      confidence: confidence(p, now),
      source: p.source,
      term: isLongTerm(p) ? ("long" as const) : ("recent" as const),
    }))
    .filter((c) => c.confidence >= MIN_CHAT_CONFIDENCE)
    .sort(rank)
    .slice(0, 8);
  const brands = prefs
    .filter((p) => p.kind === "brand" && p.polarity === "like")
    .map((p) => ({ name: p.value, confidence: confidence(p, now), source: p.source }))
    .filter((b) => b.confidence >= MIN_CHAT_CONFIDENCE)
    .sort(rank)
    .slice(0, 5);
  const dislikes = {
    categories: prefs.filter((p) => p.kind === "category" && p.polarity === "dislike").map((p) => p.value),
    brands: prefs.filter((p) => p.kind === "brand" && p.polarity === "dislike").map((p) => p.value),
  };
  const dietary = prefs.filter((p) => p.kind === "dietary").map((p) => p.value);
  const priceSensitivity = prefs.find((p) => p.kind === "priceSensitivity")?.value ?? null;
  const di = prefs.find((p) => p.kind === "discountInterest");
  const discountInterest = di && (di.source === "explicit" || confidence(di, now) >= MIN_CHAT_CONFIDENCE) ? (di.value as "da" | "ne") : null;
  const active = new Set(activeProducts(now).map((p) => p.id));
  const rejectedProductIds = prefs
    .filter((p) => p.kind === "rejected")
    .flatMap((p) => productsWithIdentity(p.value).map((x) => x.id))
    .filter((id) => active.has(id));

  const empty =
    categories.length + brands.length + dislikes.categories.length + dislikes.brands.length + dietary.length + rejectedProductIds.length === 0 &&
    !priceSensitivity &&
    !discountInterest;
  if (empty) return null;
  return { v: 1, categories, brands, dislikes, dietary, priceSensitivity, discountInterest, rejectedProductIds, preferredStoreId };
}
