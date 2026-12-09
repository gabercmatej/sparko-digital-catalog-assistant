/**
 * S8 Lead 4: consent, erase, retention, controls, isolation and concurrency of personalization storage.
 * Everything runs against the in-memory FakeRedis (prefix "test:"); never a real Redis.
 */
import { describe, expect, it } from "vitest";
import { FakeRedis, FAKE_TOKEN, FAKE_URL, fakeFetch } from "../support/fake-upstash";
import { createStore, type Store } from "@/lib/auth/store";
import { products } from "@/lib/catalog";
import {
  correctPreference,
  deleteAllPersonalization,
  getChatPersonalizationContext,
  getProfileView,
  getRecommendations,
  recordShoppingEvent,
  removePreference,
  setEnabled,
  type PersonalizationDeps,
} from "@/lib/personalization";
import { erasePersonalization, personalizationKeys } from "@/lib/personalization/keys";
import { isInferableCategory } from "@/lib/personalization/policy";
import {
  DISABLED_RETENTION_DAYS,
  MAX_PROFILE_AGE_DAYS,
  PersonalizationConflictError,
  RETENTION_DAYS,
  profileRepo,
  type ProfileRepo,
} from "@/lib/personalization/store";
import { kvFromAuthStore, setPreferredStoreId } from "@/lib/stores/preferred";
import { listStores } from "@/lib/stores/repository";
import type { ShoppingEvent } from "@/lib/personalization/schema";

const NOW = new Date("2026-10-28T11:00:00Z");
const DAY = 86_400_000;
const CAT = (() => {
  for (const p of products) for (const c of p.categories) if (isInferableCategory(c)) return c;
  throw new Error("no inferable category");
})();
let n = 0;
const stated = (preference: Extract<ShoppingEvent, { type: "stated_preference" }>["preference"]): ShoppingEvent => ({ type: "stated_preference", eventId: `s:${++n}`, preference });
const browse = (category = CAT): ShoppingEvent => ({ type: "category_browse", eventId: `b:${++n}`, category });

function make(storeOverride?: (s: Store) => Store) {
  const redis = new FakeRedis();
  const base = createStore({ url: FAKE_URL, token: FAKE_TOKEN, fetchImpl: fakeFetch(redis), prefix: "test:" });
  const store = storeOverride ? storeOverride(base) : base;
  const repo = profileRepo(store);
  const deps = (now: Date = NOW): PersonalizationDeps => ({ repo, now, preferenceKv: kvFromAuthStore(store) });
  return { redis, store, repo, deps };
}
const A = { id: "acct-a" };
const B = { id: "acct-b" };
const mine = (redis: FakeRedis, id: string) => redis.keys().filter((k) => k.includes(`:${id}:`));

describe("keys and erase", () => {
  it("lists exactly the profile key and the preferred-store key", () => {
    const { store } = make();
    expect(personalizationKeys(store, A.id)).toEqual(["test:pers:acct-a:profile", "test:pref:acct-a:store"]);
  });

  it("erases every key of A with one DEL and leaves B intact", async () => {
    const { redis, store, deps } = make();
    for (const acc of [A, B]) {
      await setEnabled(acc, true, deps());
      await recordShoppingEvent(acc, [stated({ kind: "dietary", value: "vegansko", polarity: "like" }), browse()], deps());
      await setPreferredStoreId(acc, listStores()[0].storeId, kvFromAuthStore(store));
    }
    expect(mine(redis, A.id)).toHaveLength(2);
    expect(mine(redis, B.id)).toHaveLength(2);
    const before = redis.commandCount;
    expect(await erasePersonalization(store, A.id)).toBe(2);
    expect(redis.commandCount - before).toBe(1);
    expect(mine(redis, A.id)).toEqual([]);
    expect(mine(redis, B.id)).toHaveLength(2);
    expect((await getProfileView(B, deps())).preferences.length).toBeGreaterThan(0);
  });

  it("deleteAllPersonalization removes the profile and the preferred store through the injected deps", async () => {
    const { redis, store, deps } = make();
    await setEnabled(A, true, deps());
    await setPreferredStoreId(A, listStores()[0].storeId, kvFromAuthStore(store));
    await deleteAllPersonalization(A, deps());
    expect(mine(redis, A.id)).toEqual([]);
    expect((await getProfileView(A, deps())).enabled).toBe(false);
  });
});

describe("consent: nothing is stored or learned before opt-in", () => {
  it("creates no key for an account without a profile", async () => {
    const { redis, deps } = make();
    const r = await recordShoppingEvent(A, [browse(), stated({ kind: "category", value: CAT, polarity: "like" })], deps());
    expect(r.enabled).toBe(false);
    expect(await getRecommendations(A, {}, deps())).toBeDefined();
    expect(await getChatPersonalizationContext(A, deps())).toBeNull();
    expect(await getProfileView(A, deps())).toMatchObject({ enabled: false, preferences: [] });
    expect(await setEnabled(A, false, deps())).toMatchObject({ enabled: false });
    expect(redis.keys()).toEqual([]);
  });

  it("learns nothing after opt-out (keys unchanged, no further write)", async () => {
    const { redis, deps } = make();
    await setEnabled(A, true, deps());
    await setEnabled(A, false, deps());
    const snapshot = JSON.stringify(await Promise.all(redis.keys().map((k) => [k, redis.exec(["GET", k])])));
    const writes = redis.commandCount;
    const r = await recordShoppingEvent(A, [browse(), stated({ kind: "dietary", value: "vegansko", polarity: "like" })], deps());
    expect(r.enabled).toBe(false);
    expect(await getChatPersonalizationContext(A, deps())).toBeNull();
    await getRecommendations(A, {}, deps());
    expect(JSON.stringify(await Promise.all(redis.keys().map((k) => [k, redis.exec(["GET", k])])))).toBe(snapshot);
    expect(redis.commandCount).toBeGreaterThan(writes); // reads happened...
    expect(redis.keys()).toHaveLength(1); // ...but no new key
  });
});

describe("retention", () => {
  it("exports the documented constants", () => {
    expect([RETENTION_DAYS, MAX_PROFILE_AGE_DAYS, DISABLED_RETENTION_DAYS]).toEqual([180, 365, 30]);
  });

  it("sliding TTL is 180 days right after consent", async () => {
    const { redis, deps } = make();
    await setEnabled(A, true, deps());
    expect(redis.ttl("test:pers:acct-a:profile")).toBe(180 * 86_400);
  });

  it("TTL is capped by consentAt + 365 days and is at least 1 second", async () => {
    const { redis, deps } = make();
    await setEnabled(A, true, deps());
    // 300 days later: 65 days remain, less than the 180-day sliding TTL.
    await recordShoppingEvent(A, browse(), deps(new Date(NOW.getTime() + 300 * DAY)));
    expect(redis.ttl("test:pers:acct-a:profile")).toBe(65 * 86_400);
    // 1 second before the ceiling.
    await recordShoppingEvent(A, browse(), deps(new Date(NOW.getTime() + 365 * DAY - 500)));
    expect(redis.ttl("test:pers:acct-a:profile")).toBe(1);
  });

  it("a profile older than consentAt + 365 days is deleted on load and needs re-consent", async () => {
    const { redis, deps } = make();
    await setEnabled(A, true, deps());
    await recordShoppingEvent(A, browse(), deps());
    const late = deps(new Date(NOW.getTime() + 365 * DAY + 1000));
    expect(await getProfileView(A, late)).toMatchObject({ enabled: false, preferences: [], consentAt: null });
    expect(redis.keys()).toEqual([]);
    expect((await recordShoppingEvent(A, browse(), late)).enabled).toBe(false);
    expect(redis.keys()).toEqual([]);
    const again = await setEnabled(A, true, late);
    expect(again.enabled).toBe(true);
    expect(again.consentAt).toBe(new Date(NOW.getTime() + 365 * DAY + 1000).toISOString());
  });

  it("opt-out keeps only non-sensitive explicit settings and a 30-day TTL", async () => {
    const { redis, repo, deps } = make();
    await setEnabled(A, true, deps());
    await recordShoppingEvent(
      A,
      [
        stated({ kind: "dietary", value: "vegansko", polarity: "like" }),
        stated({ kind: "priceSensitivity", value: "varcno", polarity: "like" }),
        stated({ kind: "discountInterest", value: "da", polarity: "like" }),
        stated({ kind: "category", value: CAT, polarity: "like" }),
        browse(),
      ],
      deps(),
    );
    await setEnabled(A, false, deps());
    const p = (await repo.load(A.id, NOW))!;
    expect(p.enabled).toBe(false);
    expect(Object.values(p.prefs).map((x) => x.kind)).toEqual(["category"]);
    expect(Object.values(p.prefs).every((x) => x.source === "explicit")).toBe(true);
    expect(p.seen).toEqual([]);
    expect(Object.values(p.stats).every((x) => x === 0)).toBe(true);
    expect(p.daily).toEqual({ day: "", count: 0 });
    expect(redis.ttl("test:pers:acct-a:profile")).toBe(30 * 86_400);
    const raw = JSON.stringify(redis.exec(["GET", "test:pers:acct-a:profile"]));
    expect(raw).not.toMatch(/dietary|vegansko|priceSensitivity|discountInterest/);
  });
});

describe("controls", () => {
  it("view, edit, remove one, disable, re-enable with fresh consent, delete all", async () => {
    const { redis, deps } = make();
    await setEnabled(A, true, deps());
    await recordShoppingEvent(A, [browse(), browse(), stated({ kind: "dietary", value: "vegansko", polarity: "like" })], deps());
    const v1 = await getProfileView(A, deps());
    expect(v1.enabled).toBe(true);
    expect(v1.preferences.map((p) => p.key)).toContain("dietary:vegansko");

    // edit: confirm / flip a category preference to an explicit dislike (when the inferred one exists)
    const catKey = `category:${CAT}`;
    if (v1.preferences.some((p) => p.key === catKey)) {
      expect(await correctPreference(A, catKey, "dislike", deps())).toBe(true);
      expect((await getProfileView(A, deps())).preferences.find((p) => p.key === catKey)).toMatchObject({ source: "explicit", polarity: "dislike" });
    }
    // remove a single preference
    expect(await removePreference(A, "dietary:vegansko", deps())).toBe(true);
    expect(await removePreference(A, "dietary:vegansko", deps())).toBe(false);
    expect((await getProfileView(A, deps())).preferences.map((p) => p.key)).not.toContain("dietary:vegansko");

    // disable then re-enable: needs a fresh consentAt
    await setEnabled(A, false, deps());
    expect(await getRecommendations(A, {}, deps())).toBeDefined();
    const later = new Date(NOW.getTime() + 2 * DAY);
    const re = await setEnabled(A, true, deps(later));
    expect(re.enabled).toBe(true);
    expect(re.consentAt).toBe(later.toISOString());

    await deleteAllPersonalization(A, deps());
    expect(redis.keys().filter((k) => k.includes("acct-a"))).toEqual([]);
    expect(await getProfileView(A, deps())).toMatchObject({ enabled: false, preferences: [] });
  });
});

describe("isolation", () => {
  it("events of A never appear for B", async () => {
    const { deps } = make();
    await setEnabled(A, true, deps());
    await setEnabled(B, true, deps());
    await recordShoppingEvent(A, [stated({ kind: "dietary", value: "vegansko", polarity: "like" }), browse(), browse()], deps());
    const vb = await getProfileView(B, deps());
    expect(vb.preferences).toEqual([]);
    expect(vb.stats).toMatchObject({ applied: 0 });
    expect(await getChatPersonalizationContext(B, deps())).toBeNull();
    const ctxA = await getChatPersonalizationContext(A, deps());
    expect(JSON.stringify(ctxA ?? {})).toContain("vegansko");
    expect(JSON.stringify(await getRecommendations(B, {}, deps()))).toBe(JSON.stringify(await getRecommendations(null, {}, deps())));
  });

  it.each(["a:b", "a*", "a b", "a".repeat(65), "", "a\nb", "../x"])("rejects account id %j and writes nothing", async (id) => {
    const { redis, repo, deps } = make();
    await expect(repo.update(id, NOW, () => undefined)).rejects.toThrow(/invalid account id/);
    await expect(repo.load(id)).rejects.toThrow(/invalid account id/);
    await expect(repo.remove(id)).rejects.toThrow(/invalid account id/);
    await expect(setEnabled({ id }, true, deps())).rejects.toThrow(/invalid account id/);
    expect(() => personalizationKeys(make().store, id)).toThrow(/invalid account id/);
    expect(redis.keys()).toEqual([]);
  });
});

describe("concurrency", () => {
  it("N parallel events on one account all land (CAS retry)", async () => {
    const { repo, deps } = make();
    await setEnabled(A, true, deps());
    const N = 5;
    const results = await Promise.all(Array.from({ length: N }, (_, i) => recordShoppingEvent(A, { type: "category_browse", eventId: `par:${i}`, category: CAT }, deps())));
    expect(results.every((r) => r.enabled)).toBe(true);
    const p = (await repo.load(A.id, NOW))!;
    expect(p.seen.filter((s) => s.startsWith("par:")).sort()).toEqual(Array.from({ length: N }, (_, i) => `par:${i}`).sort());
    expect(p.stats.applied + p.stats.capped + p.stats.ignored).toBe(N);
  });

  it("an always-conflicting store surfaces PersonalizationConflictError without a partial write", async () => {
    const { redis, store, deps } = make();
    await setEnabled(A, true, deps());
    const before = JSON.stringify(redis.exec(["GET", "test:pers:acct-a:profile"]));
    const conflicting: Store = { ...store, run: (async (...c: unknown[]) => (c[0] === "EVAL" ? 0 : (store.run as (...a: unknown[]) => unknown)(...c))) as Store["run"] };
    const repo: ProfileRepo = profileRepo(conflicting);
    await expect(recordShoppingEvent(A, browse(), { repo, now: NOW })).rejects.toBeInstanceOf(PersonalizationConflictError);
    expect(JSON.stringify(redis.exec(["GET", "test:pers:acct-a:profile"]))).toBe(before);
    expect(redis.keys()).toHaveLength(1);
  });
});
