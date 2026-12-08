/**
 * Synthetic-user helpers for the personalization tests. Everything runs against the in-memory FakeRedis
 * (never a real Upstash database) with an isolated "test:" prefix.
 */
import { FakeRedis, FAKE_TOKEN, FAKE_URL, fakeFetch } from "../../support/fake-upstash";
import { activeProducts } from "@/lib/activeCatalog";
import { getPrimaryOffer } from "@/lib/catalog";
import { offerPhase } from "@/lib/catalogRetention";
import { createStore } from "@/lib/auth/store";
import { setEnabled, type PersonalizationDeps } from "@/lib/personalization";
import { profileRepo, type ProfileRepo } from "@/lib/personalization/store";
import type { ShoppingEvent } from "@/lib/personalization/schema";
import type { Product } from "@/lib/types";
/** Same instant as tests/current/setup.ts (7. 12. 2026 12:00 Ljubljana). */
export const RELEASE_NOW = new Date("2026-12-07T11:00:00Z");

export const DAY = 86_400_000;
export const at = (days: number, base: Date = RELEASE_NOW) => new Date(base.getTime() + days * DAY);

export function makeRepo(): { redis: FakeRedis; repo: ProfileRepo; deps: (now?: Date) => PersonalizationDeps } {
  const redis = new FakeRedis();
  const store = createStore({ url: FAKE_URL, token: FAKE_TOKEN, fetchImpl: fakeFetch(redis), prefix: "test:" });
  const repo = profileRepo(store);
  return { redis, repo, deps: (now = RELEASE_NOW) => ({ repo, now }) };
}

/** Current (not expired/retained, not upcoming) products of a primary category, editorial order. */
export function currentIn(category: string, now: Date = RELEASE_NOW): Product[] {
  return activeProducts(now).filter((p) => {
    const o = getPrimaryOffer(p.id);
    return p.categories[0] === category && !!o && offerPhase(o, now) === "current";
  });
}

let seq = 0;
export const eid = (tag: string) => `${tag}:${++seq}`;

export const save = (productId: string): ShoppingEvent => ({ type: "save", eventId: eid(`save:${productId}`), productId });
export const view = (productId: string): ShoppingEvent => ({ type: "view", eventId: eid(`view:${productId}`), productId });
export const chat = (categories: string[], productIds: string[] = []): ShoppingEvent => ({ type: "chat_request", eventId: eid("chat"), categories, productIds });
export const browse = (category: string): ShoppingEvent => ({ type: "category_browse", eventId: eid("browse"), category });

export async function optIn(accountId: string, deps: PersonalizationDeps) {
  return setEnabled({ id: accountId }, true, deps);
}
