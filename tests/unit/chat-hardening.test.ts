/**
 * S7 R4 #4, #9, #10: chat route hardening.
 *  - V2 SSE heartbeat while the engine is quiet; aborting the request or cancelling the stream stops the engine
 *    (no further model step runs).
 *  - Same-origin check on V2 POST.
 *  - Durable, account-keyed burst limiter shared across instances, with a memory fallback on store failure.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatEngine, EngineEvent } from "@/lib/assistant/v2/contracts";
import { HEARTBEAT_FRAME, handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import { accountBurstKey, createBurstLimiter, createDurableBurstLimiter } from "@/lib/assistant/ratelimit";
import { createStore } from "@/lib/auth/store";
import { sameOrigin } from "@/lib/auth/origin";
import { FAKE_TOKEN, FAKE_URL, FakeRedis, fakeFetch } from "../support/fake-upstash";

const ON = { CHAT_V2_ENABLED: "1", NODE_ENV: "development" };
const BODY = { conversationId: "conv-1", turnId: "turn-1", text: "Koliko stane vino?", history: [] };

function req(opts: { signal?: AbortSignal; headers?: Record<string, string> } = {}): Request {
  return new Request("http://localhost/api/chat/v2", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost", ...opts.headers },
    body: JSON.stringify(BODY),
    signal: opts.signal,
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An engine that yields one event per "model step", each step taking `stepMs`; counts the steps it started. */
function slowEngine(steps: number, stepMs: number) {
  const stats = { started: 0, finished: 0, returned: false };
  const engine: ChatEngine = {
    id: "v2",
    async *run() {
      try {
        for (let i = 0; i < steps; i++) {
          stats.started++;
          await sleep(stepMs);
          stats.finished++;
          yield { type: "text_delta", text: `del ${i}. ` } as EngineEvent;
        }
        yield { type: "done", mode: "live", contextProductIds: [] } as EngineEvent;
      } finally {
        stats.returned = true;
      }
    },
  };
  return { engine, stats };
}

function deps(engine: ChatEngine, over: Partial<V2Deps> = {}): V2Deps {
  return {
    env: ON,
    rejectUnauthenticated: async () => null,
    account: async () => ({ id: "acc-1", username: "Ana", role: "reviewer" }),
    burst: () => ({ allowed: true }),
    liveQuota: async () => ({ allowed: true }),
    engine: () => engine,
    ...over,
  };
}

async function readAll(res: Response): Promise<string> {
  return await res.text();
}

describe("V2 same-origin gate (R4 #10)", () => {
  it("refuses a foreign or missing Origin with 403 before auth, burst or engine", async () => {
    const reject = vi.fn(async () => null);
    const burst = vi.fn(() => ({ allowed: true }));
    const { engine, stats } = slowEngine(1, 0);
    for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, { origin: "" }]) {
      const res = await handleV2(req({ headers }), deps(engine, { rejectUnauthenticated: reject, burst }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "forbidden" });
    }
    expect(burst).not.toHaveBeenCalled();
    expect(stats.started).toBe(0);
  });

  it("accepts same-origin (Origin = host, or Sec-Fetch-Site: same-origin without Origin)", () => {
    const mk = (h: Record<string, string>) => new Request("http://localhost/x", { method: "POST", headers: h });
    expect(sameOrigin(mk({ origin: "http://localhost", host: "localhost" }))).toBe(true);
    vi.stubEnv("VERCEL", "1"); // R6-11: x-forwarded-host is trusted on Vercel only
    expect(sameOrigin(mk({ origin: "https://sparko.example", "x-forwarded-host": "sparko.example", host: "internal" }))).toBe(true);
    vi.stubEnv("VERCEL", "");
    expect(sameOrigin(mk({ origin: "https://sparko.example", "x-forwarded-host": "sparko.example", host: "internal" }))).toBe(false);
    vi.unstubAllEnvs();
    expect(sameOrigin(mk({ "sec-fetch-site": "same-origin", host: "localhost" }))).toBe(true);
    expect(sameOrigin(mk({ "sec-fetch-site": "cross-site", host: "localhost" }))).toBe(false);
    expect(sameOrigin(mk({ host: "localhost" }))).toBe(false);
  });
});

describe("V2 SSE heartbeat (R4 #4)", () => {
  it("sends ': keep-alive' comment frames while the engine is quiet, and the events still arrive intact", async () => {
    const { engine } = slowEngine(2, 60);
    const res = await handleV2(req(), deps(engine), { heartbeatMs: 15 });
    const text = await readAll(res);
    expect(text).toContain(HEARTBEAT_FRAME);
    expect(HEARTBEAT_FRAME.startsWith(":")).toBe(true);
    // Every non-heartbeat frame is a data frame; the heartbeat never splits one.
    const frames = text.split("\n\n").filter(Boolean);
    for (const f of frames) expect(f === ": keep-alive" || /^event: \w+\ndata: \{.*\}$/.test(f)).toBe(true);
    expect(text).toContain('"type":"done"');
  });

  it("sends no heartbeat when events arrive faster than the interval", async () => {
    const { engine } = slowEngine(3, 0);
    const text = await readAll(await handleV2(req(), deps(engine), { heartbeatMs: 1000 }));
    expect(text).not.toContain(HEARTBEAT_FRAME);
  });
});

describe("V2 abort stops model calls (R4 #4)", () => {
  it("aborting the request signal stops the engine: no further step starts", async () => {
    const { engine, stats } = slowEngine(10, 30);
    const ac = new AbortController();
    const res = await handleV2(req({ signal: ac.signal }), deps(engine), { heartbeatMs: 1000 });
    const reader = res.body!.getReader();
    await reader.read(); // first event (step 1 finished)
    ac.abort();
    await sleep(150); // 5 more steps would have started by now
    expect(stats.started).toBeLessThanOrEqual(2);
    expect(stats.returned).toBe(true);
    const after = stats.started;
    await sleep(100);
    expect(stats.started).toBe(after);
  });

  it("cancelling the response stream (client went away) stops the engine", async () => {
    const { engine, stats } = slowEngine(10, 30);
    const res = await handleV2(req(), deps(engine), { heartbeatMs: 1000 });
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    await sleep(150);
    expect(stats.started).toBeLessThanOrEqual(2);
    expect(stats.returned).toBe(true);
  });
});

describe("durable account burst limiter (R4 #9)", () => {
  const store = (redis: FakeRedis, opts: { fail?: () => boolean } = {}) =>
    createStore({ url: FAKE_URL, token: FAKE_TOKEN, prefix: "test:burst:", fetchImpl: fakeFetch(redis, opts) });

  it("holds the limit across instances (two limiters, one store) and resets with the window", async () => {
    const redis = new FakeRedis();
    const s = store(redis);
    const a = createDurableBurstLimiter({ store: () => s, limit: 3, windowMs: 60_000 });
    const b = createDurableBurstLimiter({ store: () => s, limit: 3, windowMs: 60_000 });
    const key = accountBurstKey("acc-1");
    const t0 = 1_800_000_000_000 - (1_800_000_000_000 % 60_000);
    expect((await a.check(key, t0)).allowed).toBe(true);
    expect((await b.check(key, t0 + 1)).allowed).toBe(true);
    expect((await a.check(key, t0 + 2)).allowed).toBe(true);
    const over = await b.check(key, t0 + 10_000);
    expect(over).toEqual({ allowed: false, retryAfterSec: 50 });
    // Another account is unaffected.
    expect((await a.check(accountBurstKey("acc-2"), t0 + 10_000)).allowed).toBe(true);
    // Next window.
    expect((await a.check(key, t0 + 60_000)).allowed).toBe(true);
  });

  it("keys never contain the account id and carry a TTL", async () => {
    const redis = new FakeRedis();
    const s = store(redis);
    const run = vi.spyOn(s, "pipeline");
    const l = createDurableBurstLimiter({ store: () => s, limit: 3, windowMs: 60_000 });
    await l.check(accountBurstKey("acc-secret-id"));
    const cmds = run.mock.calls[0][0];
    expect(cmds.map((c) => c[0])).toEqual(["INCR", "EXPIRE"]);
    expect(String(cmds[0][1])).not.toContain("acc-secret-id");
    expect(String(cmds[0][1]).startsWith("test:burst:burst:v2a:")).toBe(true);
    expect(Number(cmds[1][2])).toBeGreaterThan(60);
  });

  it("falls back to the per-instance limiter when the store fails or is not configured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const redis = new FakeRedis();
    const broken = store(redis, { fail: () => true });
    const memory = createBurstLimiter(2, 60_000);
    const l = createDurableBurstLimiter({ store: () => broken, limit: 2, windowMs: 60_000, memory });
    expect((await l.check("k", 1000)).allowed).toBe(true);
    expect((await l.check("k", 1001)).allowed).toBe(true);
    expect((await l.check("k", 1002)).allowed).toBe(false);
    expect(warn).toHaveBeenCalled();
    const none = createDurableBurstLimiter({ store: () => null, limit: 1, windowMs: 60_000 });
    expect((await none.check("k", 1)).allowed).toBe(true);
    expect((await none.check("k", 2)).allowed).toBe(false);
    warn.mockRestore();
  });
});
