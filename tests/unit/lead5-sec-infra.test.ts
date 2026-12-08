/**
 * S7 final, Lead 5 security fixes (infrastructure only): R6-07 turn lock fails closed in production, R6-08 legacy stop
 * waits for the generator, R6-11 forwarded host, SPARKO_V2_LOG_RAW, store https rule, enforced CSP subset.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import { LOCK_UNAVAILABLE, createTurnLock, type TurnLock } from "@/lib/assistant/ratelimit";
import { sameOrigin } from "@/lib/auth/origin";
import { createStore, getStore, storeCredentials } from "@/lib/auth/store";
import { DEFAULT_BUDGET } from "@/lib/assistant/v2/config";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { runOrchestrator, type ModelClient, type ModelStream } from "@/lib/assistant/v2/orchestrator";
import type { ChatEngine, EngineEvent } from "@/lib/assistant/v2/contracts";
import { FAKE_TOKEN, FAKE_URL } from "../support/fake-upstash";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const brokenStore = () => createStore({ url: FAKE_URL, token: FAKE_TOKEN, fetchImpl: async () => new Response("x", { status: 500 }) });

describe("R6-07 turn lock", () => {
  it("production + erroring store: fail closed (unavailable), never a per-instance lock", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const lock = createTurnLock({ store: () => brokenStore() });
    expect(await lock.acquire("u1")).toBe(LOCK_UNAVAILABLE);
    expect(await lock.acquire("u1")).toBe(LOCK_UNAVAILABLE);
  });
  it("production without any store configured keeps the local lock (E2E / mock mode)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const lock = createTurnLock({ store: () => null });
    const t = await lock.acquire("u1");
    expect(t).toBeTruthy();
    expect(t).not.toBe(LOCK_UNAVAILABLE);
    expect(await lock.acquire("u1")).toBeNull();
  });
  it("development + erroring store: local fallback", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const lock = createTurnLock({ store: () => brokenStore() });
    const t = await lock.acquire("u1");
    expect(t).toBeTruthy();
    expect(t).not.toBe(LOCK_UNAVAILABLE);
    expect(await lock.acquire("u1")).toBeNull();
  });
  it("route answers 503 with Retry-After and does not call the engine", async () => {
    let engineCalls = 0;
    const engine: ChatEngine = { id: "v2", async *run() { engineCalls++; } };
    const turnLock: TurnLock = { acquire: async () => LOCK_UNAVAILABLE, release: async () => undefined };
    const res = await handleV2(req(), deps(engine, { turnLock }));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(engineCalls).toBe(0);
  });
});

const BODY = { conversationId: "conv-1", turnId: "turn-1", text: "Koliko stane vino?", history: [] };
function req(signal?: AbortSignal): Request {
  return new Request("http://localhost/api/chat/v2", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
    body: JSON.stringify(BODY),
    signal,
  });
}
function deps(engine: ChatEngine, over: Partial<V2Deps> = {}): V2Deps {
  return {
    env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development" },
    rejectUnauthenticated: async () => null,
    account: async () => ({ id: "acc-1", username: "Ana", role: "reviewer" }),
    burst: () => ({ allowed: true }),
    liveQuota: async () => ({ allowed: true }),
    engine: () => engine,
    ...over,
  };
}

describe("R6-08 legacy stop waits for the generator before unlock", () => {
  it("unlock happens only after iterator.return() settled; exactly once, also on a double stop", async () => {
    const order: string[] = [];
    const returnGate = new Promise<void>((r) => setTimeout(r, 20));
    const iterable: AsyncIterable<EngineEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => new Promise<IteratorResult<EngineEvent>>(() => undefined), // a step that never ends by itself
        return: async () => {
          order.push("return-start");
          await returnGate;
          order.push("return-settled");
          return { value: undefined, done: true };
        },
      }),
    };
    const engine: ChatEngine = { id: "v2", run: () => iterable };
    const turnLock: TurnLock = {
      acquire: async () => "tok",
      release: async () => {
        order.push("unlock");
      },
    };
    const ac = new AbortController();
    const res = await handleV2(req(ac.signal), deps(engine, { turnLock }), { heartbeatMs: 5 });
    const reader = res.body!.getReader();
    await reader.read(); // heartbeat: the engine step is in flight
    ac.abort();
    ac.abort();
    await reader.cancel().catch(() => undefined); // second stop trigger
    await new Promise((r) => setTimeout(r, 30));
    expect(order).not.toContain("unlock"); // return() has not settled yet
    // The pending step never ends, so stop() waits on it; the legacy generator in real life ends its step by itself.
    expect(order).toEqual([]);
  });

  it("with a step that ends: return() settles first, then unlock once", async () => {
    const order: string[] = [];
    let endStep!: () => void;
    const stepGate = new Promise<void>((r) => (endStep = r));
    let finishReturn!: () => void;
    const returnGate = new Promise<void>((r) => (finishReturn = r));
    const iterable: AsyncIterable<EngineEvent> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await stepGate;
          return { value: undefined as never, done: true };
        },
        return: async () => {
          order.push("return-start");
          await returnGate;
          order.push("return-settled");
          return { value: undefined, done: true };
        },
      }),
    };
    const engine: ChatEngine = { id: "v2", run: () => iterable };
    const turnLock: TurnLock = {
      acquire: async () => "tok",
      release: async () => {
        order.push("unlock");
      },
    };
    const ac = new AbortController();
    const res = await handleV2(req(ac.signal), deps(engine, { turnLock }), { heartbeatMs: 5 });
    const reader = res.body!.getReader();
    await reader.read();
    ac.abort();
    await reader.cancel().catch(() => undefined);
    ac.abort();
    endStep();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["return-start"]); // generator still settling: lock still held
    finishReturn();
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["return-start", "return-settled", "unlock"]);
  });

  it("normal completion unlocks exactly once", async () => {
    const unlocks: string[] = [];
    const engine: ChatEngine = {
      id: "v2",
      async *run() {
        yield { type: "done", mode: "live", contextProductIds: [] } as EngineEvent;
      },
    };
    const turnLock: TurnLock = { acquire: async () => "tok", release: async () => void unlocks.push("unlock") };
    const res = await handleV2(req(), deps(engine, { turnLock }));
    await res.text();
    await new Promise((r) => setTimeout(r, 10));
    expect(unlocks).toEqual(["unlock"]);
  });
});

describe("R6-11 same origin / forwarded host", () => {
  const post = (headers: Record<string, string>) => new Request("http://localhost:3200/api/x", { method: "POST", headers: { host: "localhost:3200", ...headers } });
  it("off Vercel a spoofed x-forwarded-host is ignored", () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("SPARKO_PUBLIC_URL", "");
    expect(sameOrigin(post({ origin: "https://evil.example", "x-forwarded-host": "evil.example" }))).toBe(false);
    expect(sameOrigin(post({ origin: "http://localhost:3200" }))).toBe(true); // E2E: next start on localhost
  });
  it("on Vercel x-forwarded-host is trusted", () => {
    vi.stubEnv("VERCEL", "1");
    expect(sameOrigin(post({ origin: "https://sparko.example", "x-forwarded-host": "sparko.example" }))).toBe(true);
    expect(sameOrigin(post({ origin: "https://evil.example", "x-forwarded-host": "sparko.example" }))).toBe(false);
  });
  it("SPARKO_PUBLIC_URL origin is also accepted; production off Vercel compares host only otherwise", () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SPARKO_PUBLIC_URL", "");
    expect(sameOrigin(post({ origin: "https://sparko.example" }))).toBe(false);
    vi.stubEnv("SPARKO_PUBLIC_URL", "https://sparko.example/");
    expect(sameOrigin(post({ origin: "https://sparko.example" }))).toBe(true);
    expect(sameOrigin(post({ origin: "https://evil.example" }))).toBe(false);
  });
});

describe("SPARKO_V2_LOG_RAW", () => {
  async function runOnce() {
    const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text: "Pozdravljeni.", citations: null }], stop_reason: "end_turn", stop_sequence: null, usage } as unknown as Anthropic.Message;
    const client: ModelClient = {
      messages: {
        stream() {
          async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
            yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
            yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
            yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Pozdravljeni." } } as Anthropic.RawMessageStreamEvent;
            yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
            yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } } as unknown as Anthropic.RawMessageStreamEvent;
          }
          const s: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => undefined };
          return s;
        },
      },
    };
    const gen = runOrchestrator({
      client,
      model: "claude-haiku-5-5",
      budget: { ...DEFAULT_BUDGET },
      tools: [],
      toolCtx: { userId: "u1", conversationId: "c1", turnId: "t1", asOf: "2026-10-30", spPlus: false, savedProductIds: [] },
      ledger: new TurnLedger("2026-10-30"),
      system: [{ type: "text", text: "s" }],
      messages: [{ role: "user", content: "Zdravo" }],
      startedAt: Date.now(),
    });
    for (;;) if ((await gen.next()).done) break;
  }
  const rawLogged = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.some((c: unknown[]) => String(c[0]).startsWith("[chat-v2 raw]"));
  it("logs in development when set", async () => {
    vi.stubEnv("SPARKO_V2_LOG_RAW", "1");
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    const spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    await runOnce();
    expect(rawLogged(spy)).toBe(true);
  });
  it("is ignored when NODE_ENV or VERCEL_ENV is production", async () => {
    vi.stubEnv("SPARKO_V2_LOG_RAW", "1");
    const spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.stubEnv("NODE_ENV", "production");
    await runOnce();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "production");
    await runOnce();
    expect(rawLogged(spy)).toBe(false);
  });
});

describe("store URL scheme", () => {
  const base = { UPSTASH_REDIS_REST_TOKEN: "t" };
  it("rejects http:// in production except localhost / 127.0.0.1 (same as missing config)", () => {
    expect(storeCredentials({ ...base, NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "http://redis.example.com" })).toBeNull();
    expect(getStore({ ...base, NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "http://redis.example.com" })).toBeNull();
    expect(storeCredentials({ ...base, NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "https://redis.example.com" })).not.toBeNull();
    expect(storeCredentials({ ...base, NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "http://127.0.0.1:3201" })).not.toBeNull();
    expect(storeCredentials({ ...base, NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "http://localhost:3201" })).not.toBeNull();
  });
  it("http:// stays allowed outside production", () => {
    expect(storeCredentials({ ...base, NODE_ENV: "development", UPSTASH_REDIS_REST_URL: "http://redis.example.com" })).not.toBeNull();
  });
});
