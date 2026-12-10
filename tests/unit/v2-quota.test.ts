import { describe, expect, it } from "vitest";
import { createStore } from "@/lib/auth/store";
import { checkV2Quota, ljubljanaDay, quotaLimits } from "@/lib/assistant/v2/sessionStoreQuota";

function fakeStore(opts: { fail?: boolean } = {}) {
  const counters = new Map<string, number>();
  const ttls = new Map<string, number>();
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (opts.fail) return new Response("x", { status: 500 });
    const cmds = JSON.parse(String(init?.body)) as string[][];
    const out = cmds.map(([name, key, arg]) => {
      if (name === "INCR") {
        const n = (counters.get(key) ?? 0) + 1;
        counters.set(key, n);
        return { result: n };
      }
      if (name === "EXPIRE") {
        ttls.set(key, Number(arg));
        return { result: 1 };
      }
      return { error: "unsupported" };
    });
    return new Response(JSON.stringify(out), { status: 200 });
  };
  return { counters, ttls, store: createStore({ url: "https://fake.upstash.test", token: "t", prefix: "sparko:chat2:", fetchImpl }) };
}

const NOW = new Date("2026-10-28T11:00:00Z");

describe("quotaLimits", () => {
  it("defaults", () => expect(quotaLimits({})).toEqual({ perUser: 40, global: 1500 }));
  it("parses values including 0", () => {
    expect(quotaLimits({ CHAT_V2_DAILY_USER_LIMIT: "5", CHAT_V2_DAILY_GLOBAL_LIMIT: "0" })).toEqual({ perUser: 5, global: 0 });
  });
  it("falls back on garbage and negatives", () => {
    expect(quotaLimits({ CHAT_V2_DAILY_USER_LIMIT: "abc", CHAT_V2_DAILY_GLOBAL_LIMIT: "-3" })).toEqual({ perUser: 40, global: 1500 });
    expect(quotaLimits({ CHAT_V2_DAILY_USER_LIMIT: "" })).toEqual({ perUser: 40, global: 1500 });
  });
});

describe("ljubljanaDay", () => {
  it("rolls over at Ljubljana midnight", () => {
    expect(ljubljanaDay(new Date("2026-12-03T22:30:00Z"))).toBe("2026-12-03");
    expect(ljubljanaDay(new Date("2026-12-03T23:30:00Z"))).toBe("2026-12-04");
  });
});

describe("checkV2Quota with store", () => {
  it("uses prefixed keys, 48 h expiry, allows under the limit", async () => {
    const { store, counters, ttls } = fakeStore();
    expect(await checkV2Quota("u1", { env: {}, store, now: NOW })).toEqual({ allowed: true });
    expect([...counters.keys()].sort()).toEqual(["sparko:chat2:quota:g:2026-10-28", "sparko:chat2:quota:u:u1:2026-10-28"]);
    expect([...ttls.values()]).toEqual([172800, 172800]);
  });

  it("denies over the per-user limit", async () => {
    const { store } = fakeStore();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "2" };
    expect((await checkV2Quota("u1", { env, store, now: NOW })).allowed).toBe(true);
    expect((await checkV2Quota("u1", { env, store, now: NOW })).allowed).toBe(true);
    expect(await checkV2Quota("u1", { env, store, now: NOW })).toEqual({ allowed: false, reason: "user_daily" });
    expect((await checkV2Quota("u2", { env, store, now: NOW })).allowed).toBe(true);
  });

  it("denies over the global limit", async () => {
    const { store } = fakeStore();
    const env = { CHAT_V2_DAILY_GLOBAL_LIMIT: "2" };
    await checkV2Quota("a", { env, store, now: NOW });
    await checkV2Quota("b", { env, store, now: NOW });
    expect(await checkV2Quota("c", { env, store, now: NOW })).toEqual({ allowed: false, reason: "global_daily" });
  });

  it("limit 0 means no live turns", async () => {
    const { store } = fakeStore();
    expect(await checkV2Quota("u1", { env: { CHAT_V2_DAILY_USER_LIMIT: "0" }, store, now: NOW })).toEqual({ allowed: false, reason: "user_daily" });
  });

  it("counts per Ljubljana day", async () => {
    const { store } = fakeStore();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "1" };
    const before = new Date("2026-12-03T22:59:00Z");
    const after = new Date("2026-12-03T23:30:00Z");
    expect((await checkV2Quota("u1", { env, store, now: before })).allowed).toBe(true);
    expect((await checkV2Quota("u1", { env, store, now: before })).allowed).toBe(false);
    expect((await checkV2Quota("u1", { env, store, now: after })).allowed).toBe(true);
  });

  it("A2-01: one user over its cap does not burn the global counter", async () => {
    const { store, counters } = fakeStore();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "2", CHAT_V2_DAILY_GLOBAL_LIMIT: "5" };
    const results = [];
    for (let i = 0; i < 10; i++) results.push(await checkV2Quota("u1", { env, store, now: NOW }));
    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    expect(results.slice(2).every((r) => !r.allowed && r.reason === "user_daily")).toBe(true);
    expect(counters.get("sparko:chat2:quota:g:2026-10-28")).toBe(2);
    expect(counters.get("sparko:chat2:quota:u:u1:2026-10-28")).toBe(10);
    expect(await checkV2Quota("u2", { env, store, now: NOW })).toEqual({ allowed: true });
    expect(counters.get("sparko:chat2:quota:g:2026-10-28")).toBe(3);
  });

  it("A2-01: a global-cap denial still counts on both keys; user keys never skip the user check", async () => {
    const { store, counters } = fakeStore();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "10", CHAT_V2_DAILY_GLOBAL_LIMIT: "1" };
    expect((await checkV2Quota("a", { env, store, now: NOW })).allowed).toBe(true);
    expect(await checkV2Quota("b", { env, store, now: NOW })).toEqual({ allowed: false, reason: "global_daily" });
    expect(counters.get("sparko:chat2:quota:g:2026-10-28")).toBe(2);
    expect(counters.get("sparko:chat2:quota:u:b:2026-10-28")).toBe(1);
  });

  it("fails closed on store errors", async () => {
    const { store } = fakeStore({ fail: true });
    expect(await checkV2Quota("u1", { env: {}, store, now: NOW })).toEqual({ allowed: false, reason: "store_error" });
  });
});

describe("checkV2Quota without store", () => {
  it("production denies as not_configured", async () => {
    expect(await checkV2Quota("u1", { env: { NODE_ENV: "production" }, store: null, now: NOW })).toEqual({ allowed: false, reason: "not_configured" });
  });

  it("ALLOW_UNLIMITED_AI has no effect", async () => {
    const a = await checkV2Quota("u1", { env: { NODE_ENV: "production" }, store: null, now: NOW });
    const b = await checkV2Quota("u1", { env: { NODE_ENV: "production", ALLOW_UNLIMITED_AI: "true" }, store: null, now: NOW });
    expect(b).toEqual(a);
    const memory = new Map<string, number>();
    const env = { ALLOW_UNLIMITED_AI: "true", CHAT_V2_DAILY_USER_LIMIT: "1" };
    await checkV2Quota("u1", { env, store: null, now: NOW, memory });
    expect((await checkV2Quota("u1", { env, store: null, now: NOW, memory })).allowed).toBe(false);
  });

  it("dev uses the in-memory counter with the same limits", async () => {
    const memory = new Map<string, number>();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "2", CHAT_V2_DAILY_GLOBAL_LIMIT: "3" };
    const run = (u: string) => checkV2Quota(u, { env, store: null, now: NOW, memory });
    expect((await run("a")).allowed).toBe(true);
    expect((await run("a")).allowed).toBe(true);
    expect(await run("a")).toEqual({ allowed: false, reason: "user_daily" });
    expect((await run("b")).allowed).toBe(true); // A2-01: a's user-denied attempt did not take a global slot (g = 3)
    expect(await run("c")).toEqual({ allowed: false, reason: "global_daily" });
  });

  it("A2-01 (memory): user-denied attempts do not burn the global counter", async () => {
    const memory = new Map<string, number>();
    const env = { CHAT_V2_DAILY_USER_LIMIT: "2", CHAT_V2_DAILY_GLOBAL_LIMIT: "5" };
    for (let i = 0; i < 10; i++) await checkV2Quota("a", { env, store: null, now: NOW, memory });
    expect(memory.get("g:2026-10-28")).toBe(2);
    expect(memory.get("u:a:2026-10-28")).toBe(10);
    expect(await checkV2Quota("b", { env, store: null, now: NOW, memory })).toEqual({ allowed: true });
  });

  it("resolves the store from env credentials when store is not passed", async () => {
    // No credentials -> falls to memory/production rules rather than throwing.
    expect(await checkV2Quota("u1", { env: { NODE_ENV: "production" }, now: NOW })).toEqual({ allowed: false, reason: "not_configured" });
  });
});
