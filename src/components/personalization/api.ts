"use client";
/**
 * Browser side of /api/personalization. Client-safe: imports types only from the server library.
 *
 * Nothing here runs while the global switch (NEXT_PUBLIC_SPARKO_PERSONALIZATION) is off, and events are only sent
 * once the server has said this user opted in (the server checks again and drops them otherwise).
 * Failures are silent: personalization is an extra, the app never depends on it.
 */
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import type { ProfileView } from "@/lib/personalization";
import type { RecItem } from "@/lib/personalization/rank";
import type { ShoppingEvent } from "@/lib/personalization/schema";

export type { ProfileView, RecItem };
export type Surface = "home" | "collection" | "discounts" | "new_catalogs";

const BASE = "/api/personalization";
const CHANGED = "sparko:personalization-changed";
const MAX_BATCH = 20;

/** Per-tab cache of the user's own setting: null = not asked yet. Reset on account switch (see resetPersonalizationClient). */
let enabledCache: Promise<boolean> | null = null;

export function resetPersonalizationClient() {
  enabledCache = null;
  queue.length = 0;
}

function headers(): HeadersInit {
  return { "content-type": "application/json" };
}

/** Whether this user opted in (false on any failure, while the switch is off, or when signed out). */
export function isEnabledForMe(): Promise<boolean> {
  if (!isPersonalizationAvailable()) return Promise.resolve(false);
  if (!enabledCache) {
    enabledCache = fetchProfile()
      .then((v) => !!v?.enabled)
      .catch(() => false);
  }
  return enabledCache;
}

function remember(enabled: boolean) {
  enabledCache = Promise.resolve(enabled);
}

/** Tells every mounted personalization surface to reload (after opt-in/out, a correction or delete-all). */
export function notifyPersonalizationChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGED));
}

export function onPersonalizationChanged(fn: () => void): () => void {
  window.addEventListener(CHANGED, fn);
  return () => window.removeEventListener(CHANGED, fn);
}

export async function fetchProfile(): Promise<ProfileView | null> {
  if (!isPersonalizationAvailable()) return null;
  const res = await fetch(BASE, { method: "GET", cache: "no-store", credentials: "same-origin" });
  if (!res.ok) return null;
  const view = (await res.json()) as ProfileView;
  remember(!!view.enabled);
  return view;
}

async function send(method: string, path: string, body?: unknown): Promise<ProfileView | null> {
  // S8 defense in depth: with the flag OFF nothing is sent, except the erase-everything DELETE (erasure must stay
  // possible even when the feature is switched off; the server keeps that one route available too).
  if (!isPersonalizationAvailable() && !(method === "DELETE" && path === "")) return null;
  const res = await fetch(BASE + path, {
    method,
    headers: headers(),
    credentials: "same-origin",
    cache: "no-store",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as ProfileView;
}

export async function setPersonalizationEnabled(enabled: boolean): Promise<ProfileView | null> {
  const view = await send("PUT", "", { enabled });
  remember(!!view?.enabled);
  notifyPersonalizationChanged();
  return view;
}

export async function correctPreference(key: string, polarity: "like" | "dislike"): Promise<ProfileView | null> {
  const view = await send("PATCH", `/preferences/${encodeURIComponent(key)}`, { polarity });
  notifyPersonalizationChanged();
  return view;
}

export async function removePreference(key: string): Promise<ProfileView | null> {
  const view = await send("DELETE", `/preferences/${encodeURIComponent(key)}`);
  notifyPersonalizationChanged();
  return view;
}

export async function deleteAllPersonalizationData(): Promise<void> {
  await send("DELETE", "");
  remember(false);
  notifyPersonalizationChanged();
}

export async function fetchRecommendations(req: {
  surface: Surface;
  savedProductIds: string[];
  excludeIds?: string[];
  limit: number;
}): Promise<{ enabled: boolean; items: RecItem[] } | null> {
  if (!isPersonalizationAvailable()) return null;
  // F3: no product ids leave the browser before the user opted in (the opt-in check is a GET without them).
  if (!(await isEnabledForMe())) return null;
  const res = await fetch(`${BASE}/recommendations`, {
    method: "POST",
    headers: headers(),
    credentials: "same-origin",
    cache: "no-store",
    body: JSON.stringify({
      surface: req.surface,
      savedProductIds: req.savedProductIds.slice(0, 300),
      excludeIds: (req.excludeIds ?? []).slice(0, 100),
      limit: Math.max(1, Math.min(12, req.limit)),
    }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { enabled: boolean; items: RecItem[] };
  remember(!!data.enabled);
  return data;
}

/** Sends events right away (used by the settings for explicitly stated preferences); throws on failure. */
export async function sendEventsNow(events: ShoppingEvent[]): Promise<void> {
  if (!isPersonalizationAvailable()) return;
  const res = await fetch(`${BASE}/events`, { method: "POST", headers: headers(), credentials: "same-origin", cache: "no-store", body: JSON.stringify({ events }) });
  if (!res.ok) throw new Error(String(res.status));
  notifyPersonalizationChanged();
}

/** An explicitly chosen dietary need (never inferred). */
export function stateDietary(value: "brez-glutena" | "brez-laktoze" | "vegetarijansko" | "vegansko"): Promise<void> {
  return sendEventsNow([{ type: "stated_preference", eventId: `stated:dietary:${value}:${Date.now()}`, preference: { kind: "dietary", value, polarity: "like" } }]);
}

/** The user added a recommended product ("+"). The save itself is reported separately by the tracker. */
export function trackRecommendationAccepted(surface: Surface, productId: string) {
  trackEvents([{ type: "rec_accepted", eventId: `rec:${surface}:${productId.replace(/[^\w.\-]/g, "_").slice(0, 120)}:${Date.now()}`, productId }]);
}

// ------------------------------------------------------------------ events (batched, fire-and-forget)

const queue: ShoppingEvent[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/** Queues events and sends them in batches of <= 20 after a short pause; dropped unless the user opted in. */
export function trackEvents(events: ShoppingEvent[]) {
  if (!isPersonalizationAvailable() || events.length === 0) return;
  queue.push(...events);
  if (queue.length > 200) queue.splice(0, queue.length - 200);
  if (timer) clearTimeout(timer);
  timer = setTimeout(flush, 1200);
}

async function flush() {
  timer = null;
  if (queue.length === 0) return;
  if (!(await isEnabledForMe())) {
    queue.length = 0;
    return;
  }
  while (queue.length > 0) {
    const batch = queue.splice(0, MAX_BATCH);
    // keepalive: the request survives navigation; fetch (not sendBeacon) so the Origin header passes the CSRF check.
    fetch(`${BASE}/events`, { method: "POST", headers: headers(), credentials: "same-origin", keepalive: true, body: JSON.stringify({ events: batch }) }).catch(() => {});
  }
}
