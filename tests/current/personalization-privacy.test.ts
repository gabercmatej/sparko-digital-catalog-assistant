/** Consent, off, deletion, isolation, concurrency and storage robustness (in-memory FakeRedis only). */
import { describe, expect, it } from "vitest";
import {
  correctPreference,
  deleteAllPersonalization,
  getChatPersonalizationContext,
  getProfileView,
  getRecommendations,
  recordShoppingEvent,
  removePreference,
  setEnabled,
} from "@/lib/personalization";
import { MAX_PROFILE_BYTES, RETENTION_DAYS } from "@/lib/personalization/store";
import { prefKey } from "@/lib/personalization/schema";
import { at, chat, currentIn, makeRepo, optIn, RELEASE_NOW, save } from "./helpers/personalization";

const kava = currentIn("kava");
const pivo = currentIn("pivo");
const A = { id: "acc-a" };
const B = { id: "acc-b" };

describe("default off and consent", () => {
  it("without opt-in nothing is stored and recommendations are the cold start", async () => {
    const { redis, deps } = makeRepo();
    const res = await recordShoppingEvent(A, [save(kava[0].id), chat(["kava"])], deps());
    expect(res.enabled).toBe(false);
    expect(redis.keys()).toEqual([]);
    const cold = await getRecommendations(null, { surface: "home" }, deps());
    expect(await getRecommendations(A, { surface: "home", savedProductIds: [kava[0].id] }, deps())).toEqual(cold);
    expect(await getChatPersonalizationContext(A, deps())).toBeNull();
    expect((await getProfileView(A, deps())).enabled).toBe(false);
  });

  it("turning off when never on does not create a record", async () => {
    const { redis, deps } = makeRepo();
    await setEnabled(A, false, deps());
    expect(redis.keys()).toEqual([]);
  });

  it("opt-in records consent time; learning then works", async () => {
    const { deps } = makeRepo();
    const view = await optIn(A.id, deps());
    expect(view.enabled).toBe(true);
    expect(view.consentAt).toBe(RELEASE_NOW.toISOString());
    const res = await recordShoppingEvent(A, [save(kava[0].id)], deps());
    expect(res).toMatchObject({ enabled: true, outcomes: { applied: 1 } });
    expect((await getProfileView(A, deps())).preferences.some((p) => p.key === prefKey("category", "kava"))).toBe(true);
  });

  it("off stops learning AND personalized retrieval, and drops inferred data", async () => {
    const { redis, deps } = makeRepo();
    await optIn(A.id, deps());
    await recordShoppingEvent(A, [save(kava[0].id), save(kava[1].id)], deps());
    await setEnabled(A, false, deps());
    const stored = JSON.stringify([...redis.keys()].map((k) => redis.exec(["GET", k])));
    const res = await recordShoppingEvent(A, [save(pivo[0].id)], deps());
    expect(res.enabled).toBe(false);
    expect(JSON.stringify([...redis.keys()].map((k) => redis.exec(["GET", k])))).toBe(stored);
    expect((await getProfileView(A, deps())).preferences).toEqual([]);
    const cold = await getRecommendations(null, { surface: "home" }, deps());
    expect(await getRecommendations(A, { surface: "home", savedProductIds: [kava[0].id] }, deps())).toEqual(cold);
    expect(await getChatPersonalizationContext(A, deps())).toBeNull();
  });
});

describe("user controls", () => {
  it("delete all removes the record for real (and consent with it)", async () => {
    const { redis, deps } = makeRepo();
    await optIn(A.id, deps());
    await recordShoppingEvent(A, [save(kava[0].id)], deps());
    expect(redis.keys().some((k) => k.includes("acc-a"))).toBe(true);
    await deleteAllPersonalization(A, deps());
    expect(redis.keys()).toEqual([]);
    expect(await getProfileView(A, deps())).toMatchObject({ enabled: false, consentAt: null, preferences: [] });
  });

  it("remove one preference; correct a learned one to an explicit dislike", async () => {
    const { deps } = makeRepo();
    await optIn(A.id, deps());
    await recordShoppingEvent(A, [save(kava[0].id), save(pivo[0].id)], deps());
    expect(await removePreference(A, prefKey("category", "pivo"), deps())).toBe(true);
    expect(await removePreference(A, prefKey("category", "pivo"), deps())).toBe(false);
    expect(await correctPreference(A, prefKey("category", "kava"), "dislike", deps())).toBe(true);
    const prefs = (await getProfileView(A, deps())).preferences;
    expect(prefs.find((p) => p.key === prefKey("category", "pivo"))).toBeUndefined();
    expect(prefs.find((p) => p.key === prefKey("category", "kava"))).toMatchObject({ source: "explicit", polarity: "dislike" });
    const recs = await getRecommendations(A, { surface: "home", limit: 12 }, deps());
    expect(recs.some((r) => kava.some((k) => k.id === r.productId))).toBe(false);
  });

  it("the record carries a retention TTL", async () => {
    const { redis, deps } = makeRepo();
    await optIn(A.id, deps());
    const key = redis.keys()[0];
    expect(redis.ttl(key)).toBeGreaterThan((RETENTION_DAYS - 1) * 86_400);
  });
});

describe("isolation and concurrency", () => {
  it("no cross-account leakage", async () => {
    const { deps } = makeRepo();
    await optIn(A.id, deps());
    await optIn(B.id, deps());
    const shared = save(kava[0].id); // the same eventId in two accounts is two different events
    await recordShoppingEvent(A, [shared, save(kava[1].id)], deps());
    await recordShoppingEvent(B, [shared, save(pivo[0].id)], deps());
    const a = await getProfileView(A, deps());
    const b = await getProfileView(B, deps());
    expect(a.preferences.some((p) => p.value === "pivo")).toBe(false);
    expect(b.preferences.find((p) => p.value === "kava")?.count).toBe(1);
    await deleteAllPersonalization(A, deps());
    expect((await getProfileView(B, deps())).preferences.length).toBe(b.preferences.length);
  });

  it("parallel events for one account are all applied exactly once (CAS)", async () => {
    const { deps } = makeRepo();
    await optIn(A.id, deps());
    const events = Array.from({ length: 12 }, (_, i) => save(kava[i % kava.length].id));
    await Promise.all(events.map((e) => recordShoppingEvent(A, e, deps())));
    // the same events replayed in parallel are all duplicates
    const replay = await Promise.all(events.map((e) => recordShoppingEvent(A, e, deps())));
    expect(replay.every((r) => r.outcomes.duplicate === 1 && r.outcomes.applied === 0)).toBe(true);
    const view = await getProfileView(A, deps());
    expect(view.stats).toMatchObject({ applied: 12, duplicate: 12 });
  });

  it("parallel off + events never leave learned data behind", async () => {
    const { deps } = makeRepo();
    await optIn(A.id, deps());
    await Promise.all([setEnabled(A, false, deps()), ...Array.from({ length: 6 }, (_, i) => recordShoppingEvent(A, save(pivo[i % pivo.length].id), deps()))]);
    const view = await getProfileView(A, deps());
    expect(view.enabled).toBe(false);
    expect(view.preferences.filter((p) => p.source === "inferred")).toEqual([]);
  });
});

describe("storage robustness", () => {
  it("a corrupt or foreign record is never used and is replaced on the next write", async () => {
    const { redis, deps } = makeRepo();
    await optIn(A.id, deps());
    const key = redis.keys()[0];
    redis.exec(["SET", key, JSON.stringify({ v: 3, schema: 1, accountId: "acc-b", enabled: true, prefs: {} })]);
    expect((await getProfileView(A, deps())).enabled).toBe(false);
    redis.exec(["SET", key, "{not json"]);
    const view = await optIn(A.id, deps());
    expect(view.enabled).toBe(true);
  });

  it("the profile stays bounded under heavy use", async () => {
    const { redis, deps } = makeRepo();
    await optIn(A.id, deps());
    const all = currentIn("sladkarije").concat(currentIn("sir"), currentIn("nega"), currentIn("meso"), kava, pivo);
    for (let d = 0; d < 5; d++) {
      for (let i = 0; i < all.length; i += 20) await recordShoppingEvent(A, all.slice(i, i + 20).map((p) => save(p.id)), deps(at(d)));
    }
    const raw = redis.exec(["GET", redis.keys()[0]]) as string;
    expect(raw.length).toBeLessThan(MAX_PROFILE_BYTES);
  });

  it("invalid input is counted, never thrown", async () => {
    const { deps } = makeRepo();
    await optIn(A.id, deps());
    const res = await recordShoppingEvent(A, [{ type: "save" }, "x", null, save(kava[0].id)], deps());
    expect(res.outcomes).toMatchObject({ invalid: 3, applied: 1 });
  });

  it("no store configured → everything degrades to the non-personalized behaviour", async () => {
    const deps = { repo: null, now: RELEASE_NOW };
    expect((await recordShoppingEvent(A, save(kava[0].id), deps)).enabled).toBe(false);
    expect(await getChatPersonalizationContext(A, deps)).toBeNull();
    expect((await getRecommendations(A, {}, deps)).length).toBe(6);
  });
});

describe("S8 retention (current dataset)", () => {
  it("a disabled profile no longer keeps dietary, price sensitivity or rejections (stricter than S7)", async () => {
    const { setEnabled, recordShoppingEvent } = await import("@/lib/personalization");
    const { makeRepo, RELEASE_NOW } = await import("./helpers/personalization");
    const { redis, repo, deps } = makeRepo();
    await setEnabled({ id: "acc-ret" }, true, deps());
    await recordShoppingEvent({ id: "acc-ret" }, [{ type: "stated_preference", eventId: "r:1", preference: { kind: "dietary", value: "vegansko", polarity: "like" } }], deps());
    await setEnabled({ id: "acc-ret" }, false, deps());
    const p = (await repo.load("acc-ret", RELEASE_NOW))!;
    expect(Object.keys(p.prefs)).toEqual([]);
    expect(redis.ttl("test:pers:acc-ret:profile")).toBe(30 * 86_400);
  });
});
