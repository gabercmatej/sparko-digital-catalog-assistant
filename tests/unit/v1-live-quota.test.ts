/**
 * S9 A5-01 (F-01, F-02): the V1 live-AI quota with the PRODUCTION env names (KV_REST_API_*, no UPSTASH_REDIS_REST_*,
 * ALLOW_UNLIMITED_AI=true). Everything is mocked: a fake Redis REST endpoint behind a stubbed global fetch and a spy
 * provider. No network, no real model call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatResponse } from "@/lib/types";

const mockSession = vi.hoisted(() => ({ id: "acc-a" }));
vi.mock("@/lib/auth/server", async () => {
  const origin = await vi.importActual<typeof import("@/lib/auth/origin")>("@/lib/auth/origin");
  return {
    ...origin,
    getSessionState: async () => ({ account: { id: mockSession.id, username: mockSession.id, role: "reviewer" } }),
    storeUnavailableResponse: () => Response.json({ ok: false, error: "store_unavailable" }, { status: 503 }),
  };
});

const generate = vi.hoisted(() => ({ fn: null as null | ((input: unknown) => Promise<unknown>) }));
vi.mock("@/lib/assistant/anthropic", async () => {
  const actual = await vi.importActual<typeof import("@/lib/assistant/anthropic")>("@/lib/assistant/anthropic");
  return { ...actual, providerFromEnv: () => ({ name: "spy", model: "spy", generate: (i: unknown) => generate.fn!(i) }) };
});

const KV_URL = "https://kv-fake.example.test";

/** Fake Upstash REST: INCR / EXPIRE / SET NX / EVAL enough for the chat route's limiter and quota paths. */
function fakeRedis(opts: { fail?: () => boolean } = {}) {
  const data = new Map<string, number>();
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    if (opts.fail?.()) throw new TypeError("fetch failed");
    const cmds = JSON.parse(String(init?.body)) as string[][];
    const out = cmds.map(([name, key]) => {
      if (name === "INCR") {
        const n = (data.get(key) ?? 0) + 1;
        data.set(key, n);
        return { result: n };
      }
      if (name === "EXPIRE") return { result: 1 };
      return { error: "unsupported" };
    });
    return new Response(JSON.stringify(out), { status: 200 });
  });
  return { data, urls, fetchImpl };
}

const PROD_ENV = {
  NODE_ENV: "production",
  KV_REST_API_URL: KV_URL,
  KV_REST_API_TOKEN: "fake-token-not-a-secret",
  UPSTASH_REDIS_REST_URL: "",
  UPSTASH_REDIS_REST_TOKEN: "",
  ALLOW_UNLIMITED_AI: "true",
  ANTHROPIC_API_KEY: "",
  SPARKO_STORE_PREFIX: "",
  CHAT_V2_STORE_PREFIX: "",
  CHAT_V2_DAILY_USER_LIMIT: "",
  CHAT_V2_DAILY_GLOBAL_LIMIT: "",
  CHAT_BURST_LIMIT: "",
};

/** The store clients are cached and capture `fetch` when created, so the global stub is one stable function that
 * delegates to the fake of the running test. */
let current: ReturnType<typeof fakeRedis> | null = null;
const stableFetch = (url: string | URL | Request, init?: RequestInit) => current!.fetchImpl(url, init);
function useRedis(r: ReturnType<typeof fakeRedis>) {
  current = r;
  vi.stubGlobal("fetch", stableFetch);
  return r;
}

let clock = Date.parse("2026-12-10T08:00:00Z");
let ipSeq = 0;

function stubProdEnv(extra: Record<string, string> = {}) {
  for (const [k, v] of Object.entries({ ...PROD_ENV, ...extra })) vi.stubEnv(k, v);
}

/** One V1 chat POST from a fresh IP, 61 s after the previous one (so neither the per-IP window nor the burst bucket decides). */
async function post(): Promise<ChatResponse> {
  clock += 61_000;
  vi.setSystemTime(clock);
  ipSeq += 1;
  const { POST } = await import("@/app/api/chat/route");
  const body = { conversationId: "c1", messages: [{ role: "user", text: "Živjo, kako si?" }], savedProductIds: [], spPlus: "unset" };
  const res = await POST(
    new Request("http://x/api/chat", { method: "POST", body: JSON.stringify(body), headers: { origin: "http://x", host: "x", "x-forwarded-for": `10.1.${ipSeq >> 8}.${ipSeq & 255}` } }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as ChatResponse;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  generate.fn = vi.fn(async () => ({ text: "Živjo! Kako ti lahko pomagam pri nakupih?", productIds: [] }));
  mockSession.id = "acc-a";
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("V1 /api/chat live quota with production env names (KV_* only, ALLOW_UNLIMITED_AI=true)", () => {
  it("turn 41 of one account gets the quota answer without calling the provider; turns 1-40 are live", async () => {
    stubProdEnv();
    const redis = useRedis(fakeRedis());
    for (let i = 1; i <= 40; i++) {
      const r = await post();
      expect(r.mode, `turn ${i}`).toBe("live");
    }
    expect(generate.fn).toHaveBeenCalledTimes(40);
    const over = await post();
    expect(over.mode).toBe("fallback");
    expect(over.message.text.length).toBeGreaterThan(0); // the user still gets the deterministic answer
    expect(generate.fn).toHaveBeenCalledTimes(40);
    // Store reached through the KV_* names; counters shared with V2 (chat2 namespace) and the auth namespace for the IP window.
    expect(redis.urls.every((u) => u.startsWith(KV_URL))).toBe(true);
    const keys = [...redis.data.keys()];
    expect(keys.some((k) => k.startsWith("sparko:chat2:quota:u:acc-a:2026-12-10"))).toBe(true);
    expect(keys.some((k) => k.startsWith("sparko:chat2:quota:g:2026-12-10"))).toBe(true);
    expect(keys.some((k) => k.startsWith("sparko:v2:ai:"))).toBe(true);
    // Another account is still answered live (per-account cap, not a global stop).
    mockSession.id = "acc-b";
    expect((await post()).mode).toBe("live");
  });

  it("the global daily cap stops live calls across accounts", async () => {
    stubProdEnv({ CHAT_V2_DAILY_GLOBAL_LIMIT: "3" });
    useRedis(fakeRedis());
    for (const id of ["g1", "g2", "g3"]) {
      mockSession.id = id;
      expect((await post()).mode).toBe("live");
    }
    mockSession.id = "g4";
    expect((await post()).mode).toBe("fallback");
    expect(generate.fn).toHaveBeenCalledTimes(3);
  });

  it("store unreachable: fails closed (no provider call), the user still gets the deterministic answer", async () => {
    stubProdEnv();
    let quotaCalls = 0;
    // Let the burst limiter's first call through (it has its own memory fallback); fail every quota call.
    useRedis(fakeRedis({ fail: () => ++quotaCalls > 1 }));
    const r = await post();
    expect(r.mode).toBe("fallback");
    expect(r.message.text.length).toBeGreaterThan(0);
    expect(generate.fn).not.toHaveBeenCalled();
  });

  it("no store configured in production: never live, even with ALLOW_UNLIMITED_AI=true", async () => {
    stubProdEnv({ KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
    const redis = useRedis(fakeRedis());
    const r = await post();
    expect(r.mode).toBe("fallback");
    expect(generate.fn).not.toHaveBeenCalled();
    expect(redis.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("checkLiveQuota (unit)", () => {
  it("per-IP window: request 21 in 10 minutes is refused; a store error or bad reply fails closed", async () => {
    const { checkLiveQuota } = await import("@/lib/assistant/ratelimit");
    const { createStore } = await import("@/lib/auth/store");
    const redis = fakeRedis();
    const store = createStore({ url: KV_URL, token: "t", fetchImpl: redis.fetchImpl as unknown as typeof fetch });
    const daily = vi.fn(async () => ({ allowed: true as const }));
    const env = { NODE_ENV: "production" };
    const now = Date.parse("2026-12-10T08:00:00Z");
    for (let i = 0; i < 20; i++) expect(await checkLiveQuota("ip1", { accountId: "a", env, store, daily, now })).toEqual({ allowed: true });
    expect(await checkLiveQuota("ip1", { accountId: "a", env, store, daily, now })).toEqual({ allowed: false, reason: "quota_exceeded" });
    expect(daily).toHaveBeenCalledTimes(20); // a request refused by the IP window does not consume the daily budget
    const broken = createStore({ url: KV_URL, token: "t", fetchImpl: (async () => new Response("x", { status: 500 })) as unknown as typeof fetch });
    expect(await checkLiveQuota("ip2", { accountId: "a", env, store: broken, daily, now })).toEqual({ allowed: false, reason: "limiter_error" });
  });

  it("maps the daily result: user/global → quota_exceeded, not_configured → disabled, store_error/throw → limiter_error", async () => {
    const { checkLiveQuota } = await import("@/lib/assistant/ratelimit");
    const { createStore } = await import("@/lib/auth/store");
    const store = createStore({ url: KV_URL, token: "t", fetchImpl: fakeRedis().fetchImpl as unknown as typeof fetch });
    const env = { NODE_ENV: "production" };
    const q = (daily: () => Promise<never> | Promise<{ allowed: false; reason: "user_daily" | "global_daily" | "not_configured" | "store_error" }>) =>
      checkLiveQuota("h", { accountId: "a", env, store, daily });
    expect(await q(async () => ({ allowed: false, reason: "user_daily" }))).toEqual({ allowed: false, reason: "quota_exceeded" });
    expect(await q(async () => ({ allowed: false, reason: "global_daily" }))).toEqual({ allowed: false, reason: "quota_exceeded" });
    expect(await q(async () => ({ allowed: false, reason: "not_configured" }))).toEqual({ allowed: false, reason: "limiter_not_configured" });
    expect(await q(async () => ({ allowed: false, reason: "store_error" }))).toEqual({ allowed: false, reason: "limiter_error" });
    expect(await q(async () => Promise.reject(new Error("boom")))).toEqual({ allowed: false, reason: "limiter_error" });
  });

  it("upstashConfigured accepts either name set", async () => {
    const { upstashConfigured } = await import("@/lib/assistant/ratelimit");
    expect(upstashConfigured({ KV_REST_API_URL: KV_URL, KV_REST_API_TOKEN: "t" })).toBe(true);
    expect(upstashConfigured({ UPSTASH_REDIS_REST_URL: KV_URL, UPSTASH_REDIS_REST_TOKEN: "t" })).toBe(true);
    expect(upstashConfigured({})).toBe(false);
  });
});
