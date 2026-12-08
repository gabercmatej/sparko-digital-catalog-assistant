/**
 * Personalization profile and event schema (version 1).
 *
 * The profile holds SHOPPING preferences only (categories, brands, product lines, pack sizes, interest in
 * discounts, explicit user-entered settings, rejected and useful products). It never holds raw chat text,
 * search text, locations, purchase claims or anything about the person (see docs/privacy/personalization.md).
 */
import { z } from "zod";

export const PROFILE_SCHEMA_VERSION = 1 as const;

/** What a preference is about. `product`/`rejected`/`useful` values are catalog identity keys, never names typed by the user. */
export const PREF_KINDS = [
  "category",
  "brand",
  "variant",
  "packSize",
  "product",
  "rejected",
  "useful",
  "dietary",
  "priceSensitivity",
  "discountInterest",
] as const;
export type PrefKind = (typeof PREF_KINDS)[number];

/** Interaction types the learner understands. */
export const SIGNAL_TYPES = [
  "save",
  "unsave",
  "like",
  "dislike",
  "view",
  "compare",
  "chat_request",
  "search",
  "category_browse",
  "rec_accepted",
  "rec_rejected",
  "stated_preference",
] as const;
export type SignalType = (typeof SIGNAL_TYPES)[number];

export type Pref = {
  kind: PrefKind;
  value: string;
  source: "explicit" | "inferred";
  polarity: "like" | "dislike";
  /** Signal types that contributed (bounded, unique). */
  sourceTypes: SignalType[];
  /** Decayed evidence weight as of `updatedAt` (inferred) or 1 (explicit). */
  score: number;
  /** Number of supporting interactions. */
  count: number;
  /** Distinct Ljubljana days with support (at most 5 kept); 2+ days make an inferred preference long-term. */
  days: string[];
  /** Interactions on the most recent day in `days` (same-day repeats count less). */
  dayCount: number;
  firstSeen: string;
  lastSeen: string;
  updatedAt: string;
  /** Hard expiry (ISO). Inferred preferences also decay continuously; explicit ones only expire if set. */
  expiresAt: string | null;
  /** Last catalog product id for identity-keyed kinds (product/rejected/useful); lets "back in catalog" compare. */
  ref?: string;
};

export type ProfileStats = { applied: number; duplicate: number; ignored: number; sensitiveSkipped: number; capped: number };

export type Profile = {
  /** Compare-and-set revision (shared CAS script compares this field). */
  v: number;
  schema: typeof PROFILE_SCHEMA_VERSION;
  accountId: string;
  enabled: boolean;
  consentAt: string | null;
  createdAt: string;
  updatedAt: string;
  prefs: Record<string, Pref>;
  /** Ring of the last processed event ids (idempotency). */
  seen: string[];
  stats: ProfileStats;
  daily: { day: string; count: number };
};

export const emptyStats = (): ProfileStats => ({ applied: 0, duplicate: 0, ignored: 0, sensitiveSkipped: 0, capped: 0 });

export function newProfile(accountId: string, now: Date): Profile {
  const iso = now.toISOString();
  return {
    v: 0,
    schema: PROFILE_SCHEMA_VERSION,
    accountId,
    enabled: false,
    consentAt: null,
    createdAt: iso,
    updatedAt: iso,
    prefs: {},
    seen: [],
    stats: emptyStats(),
    daily: { day: "", count: 0 },
  };
}

export const prefKey = (kind: PrefKind, value: string) => `${kind}:${value}`;

// ------------------------------------------------------------------ events (validated at the API boundary)

const id = z.string().min(1).max(160);
const eventId = z.string().min(1).max(160).regex(/^[\w:.\-|]+$/);
const slug = z.string().min(1).max(60).regex(/^[a-z0-9-]+$/);
const ids = z.array(id).min(1).max(6);

export const DIETARY_OPTIONS = ["brez-glutena", "brez-laktoze", "vegetarijansko", "vegansko"] as const;
export const PRICE_SENSITIVITY = ["varcno", "uravnotezeno", "kakovost"] as const;

const statedPreference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("category"), value: slug, polarity: z.enum(["like", "dislike"]) }),
  z.object({ kind: z.literal("brand"), value: z.string().min(1).max(60), polarity: z.enum(["like", "dislike"]) }),
  z.object({ kind: z.literal("dietary"), value: z.enum(DIETARY_OPTIONS), polarity: z.literal("like") }),
  z.object({ kind: z.literal("priceSensitivity"), value: z.enum(PRICE_SENSITIVITY), polarity: z.literal("like") }),
  z.object({ kind: z.literal("discountInterest"), value: z.enum(["da", "ne"]), polarity: z.literal("like") }),
]);
export type StatedPreference = z.infer<typeof statedPreference>;

export const shoppingEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("save"), eventId, productId: id }),
  z.object({ type: z.literal("unsave"), eventId, productId: id }),
  z.object({ type: z.literal("like"), eventId, productId: id }),
  z.object({ type: z.literal("dislike"), eventId, productId: id }),
  z.object({ type: z.literal("view"), eventId, productId: id }),
  z.object({ type: z.literal("compare"), eventId, productIds: ids }),
  /** Chat: products the assistant resolved for an explicit request, and/or resolved category slugs. Never the message text. */
  z.object({ type: z.literal("chat_request"), eventId, productIds: z.array(id).max(6).optional(), categories: z.array(slug).max(3).optional() }),
  /** Search resolved to catalog products/categories on the caller's side. The query text is never sent. */
  z.object({ type: z.literal("search"), eventId, productIds: z.array(id).max(6).optional(), categories: z.array(slug).max(3).optional() }),
  z.object({ type: z.literal("category_browse"), eventId, category: slug }),
  z.object({ type: z.literal("rec_accepted"), eventId, productId: id }),
  z.object({ type: z.literal("rec_rejected"), eventId, productId: id }),
  z.object({ type: z.literal("stated_preference"), eventId, preference: statedPreference }),
]);
export type ShoppingEvent = z.infer<typeof shoppingEventSchema>;

export const MAX_EVENTS_PER_REQUEST = 20;
export const eventBatchSchema = z.object({ events: z.array(shoppingEventSchema).min(1).max(MAX_EVENTS_PER_REQUEST) });

/** Light structural check for a stored profile (anything else is treated as absent and rebuilt). */
export function isProfile(x: unknown, accountId: string): x is Profile {
  if (!x || typeof x !== "object") return false;
  const p = x as Partial<Profile>;
  return (
    p.schema === PROFILE_SCHEMA_VERSION &&
    p.accountId === accountId &&
    typeof p.v === "number" &&
    typeof p.enabled === "boolean" &&
    !!p.prefs &&
    typeof p.prefs === "object" &&
    Array.isArray(p.seen)
  );
}
