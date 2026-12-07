/**
 * S7 R4 #8: chat session robustness.
 *  - One running turn per account: a second concurrent V2 turn is refused (409 turn_in_progress) before it touches the
 *    quota or the model; the lock is given back when the stream ends or is cancelled; it is shared across instances
 *    through the store and falls back to a per-instance lock without one.
 *  - A 401 during chat maps to "unauthorized" and leads to /prijava?next=<same screen> (the draft / question stays in
 *    the account's conversation).
 *  - Persisted V2 message state is shape-validated on load.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatEngine, EngineEvent } from "@/lib/assistant/v2/contracts";
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import { createTurnLock, TURN_LOCK_SECONDS } from "@/lib/assistant/ratelimit";
import { createStore } from "@/lib/auth/store";
import { failureText, loginUrlFor, statusToFailure } from "@/lib/chat/messages";
import { sanitize } from "@/lib/store/persistence";
import { FAKE_TOKEN, FAKE_URL, FakeRedis, fakeFetch } from "../support/fake-upstash";

const ON = { CHAT_V2_ENABLED: "1", NODE_ENV: "development" };
const BODY = { conversationId: "conv-1", turnId: "turn-1", text: "Koliko stane vino?", history: [] };

function req(): Request {
  return new Request("http://localhost/api/chat/v2", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
    body: JSON.stringify(BODY),
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function slowEngine(steps: number, stepMs: number) {
  const stats = { started: 0 };
  const engine: ChatEngine = {
    id: "v2",
    async *run() {
      for (let i = 0; i < steps; i++) {
        stats.started++;
        await sleep(stepMs);
        yield { type: "text_delta", text: `del ${i}. ` } as EngineEvent;
      }
      yield { type: "done", mode: "live", contextProductIds: [] } as EngineEvent;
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

function sharedStore() {
  const redis = new FakeRedis();
  const make = () => createStore({ url: FAKE_URL, token: FAKE_TOKEN, prefix: "test:turn:", fetchImpl: fakeFetch(redis) });
  return { redis, make };
}

describe("createTurnLock (R4 #8)", () => {
  it("takes, refuses a second holder, gives back; shared by two instances through the store", async () => {
    const { redis, make } = sharedStore();
    const a = createTurnLock({ store: make });
    const b = createTurnLock({ store: make });
    const ta = await a.acquire("u1");
    expect(ta).toBeTruthy();
    expect(await b.acquire("u1")).toBeNull(); // other instance, same account
    expect(await b.acquire("u2")).toBeTruthy(); // other account is independent
    expect(redis.ttl("test:turn:turn:u1")).toBe(TURN_LOCK_SECONDS);
    await a.release("u1", ta!);
    expect(await b.acquire("u1")).toBeTruthy();
  });

  it("without a store, or when the store fails, a per-instance lock decides (an outage never blocks chat)", async () => {
    const none = createTurnLock({ store: () => null });
    const t1 = await none.acquire("u1");
    expect(t1).toBeTruthy();
    expect(await none.acquire("u1")).toBeNull();
    await none.release("u1", t1!);
    expect(await none.acquire("u1")).toBeTruthy();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const broken = createStore({ url: FAKE_URL, token: FAKE_TOKEN, prefix: "test:turn:", fetchImpl: async () => new Response("x", { status: 500 }) });
    const failing = createTurnLock({ store: () => broken });
    const t2 = await failing.acquire("u1");
    expect(t2).toBeTruthy();
    expect(await failing.acquire("u1")).toBeNull();
    await failing.release("u1", t2!);
    expect(await failing.acquire("u1")).toBeTruthy();
    warn.mockRestore();
  });

  it("a lost release expires after the TTL (lock longer than maxDuration 60 s)", async () => {
    expect(TURN_LOCK_SECONDS).toBeGreaterThan(60);
    const { redis, make } = sharedStore();
    const lock = createTurnLock({ store: make, ttlSeconds: 1 });
    expect(await lock.acquire("u1")).toBeTruthy();
    const t0 = Date.now();
    redis.now = () => t0 + 1500;
    expect(await createTurnLock({ store: make, ttlSeconds: 1 }).acquire("u1")).toBeTruthy();
  });

  it("M4: late release of turn A does not delete turn B's lock (owner token, compare-and-delete)", async () => {
    const { redis, make } = sharedStore();
    const instA = createTurnLock({ store: make, ttlSeconds: 1 });
    const instB = createTurnLock({ store: make, ttlSeconds: 1 });
    const tokenA = await instA.acquire("u1");
    expect(tokenA).toBeTruthy();
    // A's lock expires (A is still running, e.g. stuck past the TTL); B takes the lock.
    const t0 = Date.now();
    redis.now = () => t0 + 1500;
    const tokenB = await instB.acquire("u1");
    expect(tokenB).toBeTruthy();
    expect(tokenB).not.toBe(tokenA);
    // A finally finishes and releases with its own (stale) token: B's lock must survive.
    await instA.release("u1", tokenA!);
    expect(await createTurnLock({ store: make, ttlSeconds: 1 }).acquire("u1")).toBeNull();
    // B's own release frees it.
    await instB.release("u1", tokenB!);
    expect(await createTurnLock({ store: make, ttlSeconds: 1 }).acquire("u1")).toBeTruthy();
  });

  it("M4: per-instance fallback also only releases the owner's lock", async () => {
    const lock = createTurnLock({ store: () => null });
    const t1 = await lock.acquire("u1");
    await lock.release("u1", "someone-else");
    expect(await lock.acquire("u1")).toBeNull();
    await lock.release("u1", t1!);
    expect(await lock.acquire("u1")).toBeTruthy();
  });
});

describe("V2 handler: one turn per account (R4 #8)", () => {
  it("a second concurrent turn gets 409 turn_in_progress without touching quota or engine", async () => {
    const { make } = sharedStore();
    const turnLock = createTurnLock({ store: make });
    const first = slowEngine(3, 30);
    const r1 = await handleV2(req(), deps(first.engine, { turnLock }));
    expect(r1.status).toBe(200);

    const liveQuota = vi.fn(async () => ({ allowed: true }));
    const second = slowEngine(1, 0);
    const r2 = await handleV2(req(), deps(second.engine, { turnLock, liveQuota }));
    expect(r2.status).toBe(409);
    expect(await r2.json()).toMatchObject({ code: "turn_in_progress" });
    expect(liveQuota).not.toHaveBeenCalled();
    expect(second.stats.started).toBe(0);

    await r1.text(); // first stream completes -> lock released
    await sleep(5);
    const third = slowEngine(1, 0);
    const r3 = await handleV2(req(), deps(third.engine, { turnLock }));
    expect(r3.status).toBe(200);
    await r3.text();
  });

  it("cancelling the stream gives the lock back", async () => {
    const turnLock = createTurnLock({ store: () => null });
    const { engine } = slowEngine(20, 20);
    const r1 = await handleV2(req(), deps(engine, { turnLock }));
    expect(r1.status).toBe(200);
    const reader = r1.body!.getReader();
    await reader.read();
    await reader.cancel();
    await sleep(5);
    const r2 = await handleV2(req(), deps(slowEngine(1, 0).engine, { turnLock }));
    expect(r2.status).toBe(200);
    await r2.text();
  });
});

describe("401 during chat (R4 #8)", () => {
  it("maps 401 / code unauthorized to 'unauthorized' with a re-login text", () => {
    expect(statusToFailure(401)).toBe("unauthorized");
    expect(statusToFailure(403, "unauthorized")).toBe("unauthorized");
    expect(statusToFailure(409, "turn_in_progress")).toBe("bad_request");
    expect(statusToFailure(429)).toBe("rate_limited");
    expect(failureText("unauthorized")).toMatch(/Prijava je potekla/);
  });

  it("login URL brings the reviewer back to the same screen, never off-site", () => {
    expect(loginUrlFor("/")).toBe("/prijava");
    expect(loginUrlFor("/klepet")).toBe("/prijava?next=%2Fklepet");
    expect(loginUrlFor("/letak", "?stran=3")).toBe("/prijava?next=%2Fletak%3Fstran%3D3");
    expect(loginUrlFor("//evil.example")).toBe("/prijava");
    expect(loginUrlFor("")).toBe("/prijava");
  });
});

describe("persisted V2 message state is shape-validated (R4 #8)", () => {
  const conv = (messages: unknown[]) => ({ conversations: [{ id: "c1", title: "t", createdAt: 1, updatedAt: 2, messages }] });

  it("keeps valid V2 fields and drops malformed ones", () => {
    const state = sanitize(
      conv([
        {
          id: "m1",
          role: "assistant",
          createdAt: 5,
          text: "Ponudba",
          status: "ok",
          engine: "v2",
          catalogMode: "archive",
          archive: { validFrom: "2026-11-25", validTo: "2026-12-01" },
          blocks: [{ type: "notice", text: "x" }, "junk", { noType: true }],
          actions: [{ type: "open_leaflet", productId: "p1" }, { type: "open_leaflet" }],
          contextProductIds: ["p1", 7],
          mode: "live",
        },
        {
          id: "m2",
          role: "assistant",
          createdAt: "yesterday",
          text: "x",
          status: "weird",
          engine: "v3",
          catalogMode: "future",
          archive: { validFrom: 1 },
          blocks: "nope",
          mode: "paid",
          evil: "<script>",
        },
        { id: "m3", role: "assistant", text: "", status: "pending" },
        { id: "m4", role: "system", text: "x" },
      ]),
    );
    const [m1, m2, m3] = state.conversations[0].messages as unknown as Record<string, unknown>[];
    expect(state.conversations[0].messages).toHaveLength(3);
    expect(m1).toMatchObject({ engine: "v2", catalogMode: "archive", archive: { validFrom: "2026-11-25", validTo: "2026-12-01" }, mode: "live" });
    expect(m1.blocks).toEqual([{ type: "notice", text: "x" }]);
    expect(m1.actions).toEqual([{ type: "open_leaflet", productId: "p1" }]);
    expect(m1.contextProductIds).toEqual(["p1"]);
    expect(m2).toEqual({ id: "m2", role: "assistant", createdAt: 0, text: "x", status: "ok" });
    expect(m3).toMatchObject({ status: "error", text: "Odgovor je bil prekinjen." });
  });
});
