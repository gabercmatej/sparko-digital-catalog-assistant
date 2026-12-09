/**
 * Personalization public API (contract C4). Server-only.
 *
 * - Default OFF: nothing is learned or stored until the user opts in (setEnabled(true)).
 * - Off stops both learning (events are dropped without a write) and personalized retrieval (cold start).
 * - Every function degrades to the non-personalized behaviour when the durable store is missing or failing.
 * - No model calls: learning and ranking are deterministic.
 */
import { productsWithIdentity } from "@/lib/catalog";
import { serverNow } from "@/lib/clock";
import { categoryLabel } from "@/lib/recommendations";
import { chatHintsFromProfile, type ChatPersonalizationHints } from "./chatContext";
import { applyEvent, applyStated, confidence, isActivePref, isLongTerm, prune, type ApplyOutcome } from "./learn";
import { rankRecommendations, type RecContext, type RecItem } from "./rank";
import { DIETARY_OPTIONS, PRICE_SENSITIVITY, emptyStats, shoppingEventSchema, type Pref, type Profile, type ProfileStats, type ShoppingEvent } from "./schema";
import { defaultPreferenceKv, PreferredStoreError, setPreferredStoreId, type PreferenceKv } from "@/lib/stores/preferred";
import { getStore } from "@/lib/auth/store";
import { erasePersonalization } from "./keys";
import { defaultRepo, type ProfileRepo } from "./store";
import { getPreferredStoreIdForPersonalization, type AccountRef } from "./storeAdapter";

export type { ChatPersonalizationHints } from "./chatContext";
export type { RecContext, RecItem, RecSurface } from "./rank";
export type { ShoppingEvent } from "./schema";
export type { AccountRef } from "./storeAdapter";
export { isPersonalizationAvailable } from "./flag";

/** `preferenceKv` (A-09) is only used by deleteAllPersonalization: the preferred-store key it also deletes. */
export type PersonalizationDeps = { repo?: ProfileRepo | null; now?: Date; preferenceKv?: PreferenceKv | null };

const repoOf = (deps?: PersonalizationDeps) => (deps && "repo" in deps ? (deps.repo ?? null) : defaultRepo());
const nowOf = (deps?: PersonalizationDeps) => deps?.now ?? serverNow();

function logFailure(op: string, err: unknown) {
  // Observable without logging any profile content.
  console.warn(`[personalization] ${op} failed: ${err instanceof Error ? err.name : "error"}`);
}

// ------------------------------------------------------------------ learning

export type RecordResult = {
  /** False when personalization is off (or storage unavailable): nothing was learned or written. */
  enabled: boolean;
  outcomes: Record<ApplyOutcome | "invalid", number>;
};

const emptyOutcomes = (): RecordResult["outcomes"] => ({ applied: 0, duplicate: 0, ignored: 0, capped: 0, disabled: 0, invalid: 0 });

/**
 * Record one or more shopping events (idempotent by eventId). Never throws for bad input; returns counts.
 * Writes nothing when the profile is absent or disabled.
 */
export async function recordShoppingEvent(account: AccountRef, event: ShoppingEvent | ShoppingEvent[] | unknown, deps?: PersonalizationDeps): Promise<RecordResult> {
  const outcomes = emptyOutcomes();
  const list = (Array.isArray(event) ? event : [event]).slice(0, 20);
  const valid: ShoppingEvent[] = [];
  for (const e of list) {
    const parsed = shoppingEventSchema.safeParse(e);
    if (parsed.success) valid.push(parsed.data);
    else outcomes.invalid += 1;
  }
  const repo = repoOf(deps);
  if (!repo || valid.length === 0) return { enabled: false, outcomes };
  const now = nowOf(deps);
  let enabled = false;
  await repo.update(account.id, now, (p) => {
    // Retries re-run this function on a fresh copy: reset the counts each time.
    Object.assign(outcomes, emptyOutcomes(), { invalid: outcomes.invalid });
    enabled = p.enabled;
    if (!p.enabled) {
      outcomes.disabled += valid.length;
      return false;
    }
    for (const e of valid) outcomes[applyEvent(p, e, now)] += 1;
    prune(p, now);
    return outcomes.applied + outcomes.duplicate + outcomes.ignored + outcomes.capped > 0;
  });
  return { enabled, outcomes };
}

// ------------------------------------------------------------------ retrieval

async function loadEnabled(account: AccountRef | null, deps?: PersonalizationDeps): Promise<Profile | null> {
  if (!account) return null;
  const repo = repoOf(deps);
  if (!repo) return null;
  try {
    const p = await repo.load(account.id, nowOf(deps));
    return p?.enabled ? p : null;
  } catch (err) {
    logFailure("load", err);
    return null;
  }
}

/** Recommendations for a surface. `account` null (or personalization off) → non-personalized cold start. */
export async function getRecommendations(account: AccountRef | null, ctx: RecContext = {}, deps?: PersonalizationDeps): Promise<RecItem[]> {
  return (await getRecommendationsWithState(account, ctx, deps)).items;
}

/** Same as getRecommendations, plus whether the user's personalization is on (the UI shows its section only then). */
export async function getRecommendationsWithState(account: AccountRef | null, ctx: RecContext = {}, deps?: PersonalizationDeps): Promise<{ enabled: boolean; items: RecItem[] }> {
  const profile = await loadEnabled(account, deps);
  const preferredStoreId = profile && account ? await getPreferredStoreIdForPersonalization(account).catch(() => null) : null;
  return { enabled: !!profile, items: rankRecommendations(profile, { ...ctx, now: ctx.now ?? nowOf(deps), preferredStoreId }) };
}

/** Hints for the chat, or null when personalization is off / nothing confident is known. */
export async function getChatPersonalizationContext(account: AccountRef, deps?: PersonalizationDeps): Promise<ChatPersonalizationHints | null> {
  const profile = await loadEnabled(account, deps);
  if (!profile) return null;
  const store = await getPreferredStoreIdForPersonalization(account).catch(() => null);
  return chatHintsFromProfile(profile, nowOf(deps), store);
}

// ------------------------------------------------------------------ user controls

function preferenceKvOf(deps?: PersonalizationDeps): PreferenceKv | null {
  if (deps && "preferenceKv" in deps) return deps.preferenceKv ?? null;
  try {
    return defaultPreferenceKv();
  } catch (e) {
    if (e instanceof PreferredStoreError && e.code === "unavailable") return null; // no durable store configured
    throw e;
  }
}

/**
 * Deletes every personalization record of the account (also resets consent to OFF) and, A-09, the account's
 * preferred-store key (`pref:<id>:store`), which personalization reads. Failures propagate: the caller must not
 * report a deletion that did not happen.
 */
export async function deleteAllPersonalization(account: AccountRef, deps?: PersonalizationDeps): Promise<void> {
  // Works even when the feature switch is OFF: data written while it was ON must stay deletable.
  const repo = deps && "repo" in deps ? (deps.repo ?? null) : defaultRepo({ ignoreSwitch: true });
  if (repo) await repo.remove(account.id);
  const kv = preferenceKvOf(deps);
  if (kv) await setPreferredStoreId(account, null, kv);
  if (!deps || (!("repo" in deps) && !("preferenceKv" in deps))) {
    // Production path: finally one DEL of every per-account personalization key (keys.ts), a safety net that
    // also covers any key the two repos above did not know about.
    const store = getStore();
    if (store) await erasePersonalization(store, account.id);
  }
}

export type PreferenceView = {
  key: string;
  kind: Pref["kind"];
  value: string;
  label: string;
  source: Pref["source"];
  polarity: Pref["polarity"];
  confidence: number;
  term: "long" | "recent";
  count: number;
  lastSeen: string;
  expiresAt: string | null;
};

export type ProfileView = {
  enabled: boolean;
  consentAt: string | null;
  updatedAt: string | null;
  preferences: PreferenceView[];
  stats: ProfileStats | null;
};

const DIETARY_LABEL: Record<(typeof DIETARY_OPTIONS)[number], string> = {
  "brez-glutena": "Brez glutena",
  "brez-laktoze": "Brez laktoze",
  vegetarijansko: "Vegetarijansko",
  vegansko: "Vegansko",
};
const PRICE_LABEL: Record<(typeof PRICE_SENSITIVITY)[number], string> = {
  varcno: "Varčno nakupovanje",
  uravnotezeno: "Uravnoteženo",
  kakovost: "Kakovost pred ceno",
};

export function preferenceLabel(p: Pick<Pref, "kind" | "value">): string {
  switch (p.kind) {
    case "category":
      return categoryLabel(p.value);
    case "brand":
      return p.value;
    case "variant":
      return p.value.replace("|", " · ");
    case "packSize": {
      const [cat, size] = p.value.split("|");
      return `${categoryLabel(cat)} · ${size}`;
    }
    case "product":
    case "rejected":
    case "useful":
      return productsWithIdentity(p.value)[0]?.name ?? "Izdelek";
    case "dietary":
      return DIETARY_LABEL[p.value as keyof typeof DIETARY_LABEL] ?? p.value;
    case "priceSensitivity":
      return PRICE_LABEL[p.value as keyof typeof PRICE_LABEL] ?? p.value;
    case "discountInterest":
      return p.value === "ne" ? "Akcije me ne zanimajo posebej" : "Zanimajo me akcije";
  }
}

export function viewProfile(profile: Profile | null, now: Date): ProfileView {
  if (!profile) return { enabled: false, consentAt: null, updatedAt: null, preferences: [], stats: null };
  const preferences = Object.entries(profile.prefs)
    .filter(([, p]) => isActivePref(p, now))
    .map(([key, p]) => ({
      key,
      kind: p.kind,
      value: p.value,
      label: preferenceLabel(p),
      source: p.source,
      polarity: p.polarity,
      confidence: confidence(p, now),
      term: isLongTerm(p) ? ("long" as const) : ("recent" as const),
      count: p.count,
      lastSeen: p.lastSeen,
      expiresAt: p.expiresAt,
    }))
    .sort((a, b) => (a.source === b.source ? b.confidence - a.confidence : a.source === "explicit" ? -1 : 1) || a.key.localeCompare(b.key));
  return { enabled: profile.enabled, consentAt: profile.consentAt, updatedAt: profile.updatedAt, preferences, stats: profile.stats };
}

export async function getProfileView(account: AccountRef, deps?: PersonalizationDeps): Promise<ProfileView> {
  const repo = repoOf(deps);
  const profile = repo ? await repo.load(account.id, nowOf(deps)) : null;
  return viewProfile(profile, nowOf(deps));
}

/** Explicit, non-sensitive kinds that survive an opt-out (everything else is dropped). */
const KEPT_WHEN_DISABLED = new Set<Pref["kind"]>(["category", "brand", "variant", "packSize", "product"]);

function isMinimalDisabled(p: Profile): boolean {
  return (
    Object.values(p.prefs).every((x) => x.source === "explicit" && KEPT_WHEN_DISABLED.has(x.kind)) &&
    p.seen.length === 0 &&
    Object.values(p.stats).every((n) => n === 0) &&
    p.daily.count === 0 &&
    p.daily.day === ""
  );
}

/** Drops inferred prefs, dietary, priceSensitivity, discountInterest, rejected/useful, the seen ring and counters. */
function pruneForDisabled(p: Profile): void {
  for (const [k, x] of Object.entries(p.prefs)) if (x.source !== "explicit" || !KEPT_WHEN_DISABLED.has(x.kind)) delete p.prefs[k];
  p.seen = [];
  p.stats = emptyStats();
  p.daily = { day: "", count: 0 };
}

/**
 * Opt in / out. Opting out keeps only non-sensitive explicit settings (category, brand, variant, pack size,
 * product) and drops everything else (inferred, dietary, price sensitivity, rejected/useful, counters), and the
 * disabled profile gets a short TTL (DISABLED_RETENTION_DAYS). Opting in again sets a fresh consentAt. Use
 * deleteAllPersonalization to remove everything.
 */
export async function setEnabled(account: AccountRef, enabled: boolean, deps?: PersonalizationDeps): Promise<ProfileView> {
  const repo = repoOf(deps);
  if (!repo) throw new Error("personalization store unavailable");
  const now = nowOf(deps);
  const profile = await repo.update(account.id, now, (p) => {
    if (!enabled && p.v === 0) return false; // never create a record just to say "off"
    if (p.enabled === enabled && (enabled || isMinimalDisabled(p))) return false;
    p.enabled = enabled;
    p.updatedAt = now.toISOString();
    if (enabled) p.consentAt = now.toISOString();
    else pruneForDisabled(p);
  });
  return viewProfile(profile.v === 0 ? null : profile, now);
}

/** Remove one preference (any kind). Returns false when it did not exist. */
export async function removePreference(account: AccountRef, key: string, deps?: PersonalizationDeps): Promise<boolean> {
  const repo = repoOf(deps);
  if (!repo) return false;
  let removed = false;
  await repo.update(account.id, nowOf(deps), (p) => {
    removed = key in p.prefs;
    if (!removed) return false;
    delete p.prefs[key];
    p.updatedAt = nowOf(deps).toISOString();
  });
  return removed;
}

/**
 * Correct a learned category/brand preference: confirm it ("like") or flip it to an explicit dislike.
 * The corrected preference becomes explicit (user-entered). Requires personalization to be on.
 */
export async function correctPreference(account: AccountRef, key: string, polarity: "like" | "dislike", deps?: PersonalizationDeps): Promise<boolean> {
  const repo = repoOf(deps);
  if (!repo) return false;
  const now = nowOf(deps);
  let ok = false;
  await repo.update(account.id, now, (p) => {
    const cur = p.prefs[key];
    ok = !!cur && p.enabled && (cur.kind === "category" || cur.kind === "brand");
    if (!ok || !cur) return false;
    const kind = cur.kind as "category" | "brand";
    delete p.prefs[key];
    ok = applyStated(p, { kind, value: cur.value, polarity }, now);
    p.updatedAt = now.toISOString();
    return ok;
  });
  return ok;
}
