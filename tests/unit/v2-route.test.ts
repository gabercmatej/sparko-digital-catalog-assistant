import { describe, expect, it, vi } from "vitest";
import type { ChatEngine, EngineEvent, EngineTurnInput } from "@/lib/assistant/v2/contracts";
import type { V2EngineOptions } from "@/lib/assistant/v2/engine";
import { parseSse } from "@/lib/assistant/v2/stream";
import { handleV2, MAX_BODY_BYTES, parseBody, probeV2, type V2Deps } from "@/app/api/chat/v2/handler";

const ON = { CHAT_V2_ENABLED: "1", NODE_ENV: "development" };

type EngineCall = { opts: Pick<V2EngineOptions, "client" | "offlineReason">; inputs: EngineTurnInput[] };

function fakeEngine(events: EngineEvent[], call: EngineCall, throwAfter?: number): ChatEngine {
  return {
    id: "v2",
    async *run(input) {
      call.inputs.push(input);
      let i = 0;
      for (const e of events) {
        if (throwAfter !== undefined && i === throwAfter) throw new Error("secret internal detail");
        i++;
        yield e;
      }
      if (throwAfter !== undefined && i === throwAfter) throw new Error("secret internal detail");
    },
  };
}

const EVENTS: EngineEvent[] = [
  { type: "text_delta", text: "Živjo." },
  { type: "done", mode: "live", contextProductIds: [] },
];

function deps(over: Partial<V2Deps> = {}, events = EVENTS, throwAfter?: number): { deps: V2Deps; call: EngineCall } {
  const call: EngineCall = { opts: {}, inputs: [] };
  const d: V2Deps = {
    env: ON,
    rejectUnauthenticated: async () => null,
    userId: async () => "acc-1",
    burst: () => ({ allowed: true }),
    liveQuota: async () => ({ allowed: true }),
    ipHash: () => "iphash",
    engine: (opts) => {
      call.opts = opts;
      return fakeEngine(events, call, throwAfter);
    },
    ...over,
  };
  return { deps: d, call };
}

const BODY = { conversationId: "conv-1", turnId: "turn-1", text: "Koliko stane vino?", history: [], spPlus: "yes", savedProductIds: ["a-1"] };

function req(body: unknown = BODY, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/chat/v2", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function events(res: Response): Promise<EngineEvent[]> {
  return parseSse(await res.text()).events;
}

describe("handleV2 gates", () => {
  it("404s when the flag is off or in production, before anything else runs", async () => {
    const reject = vi.fn(async () => null);
    for (const env of [{}, { CHAT_V2_ENABLED: "0", NODE_ENV: "development" }, { CHAT_V2_ENABLED: "1", NODE_ENV: "production" }]) {
      const { deps: d } = deps({ env, rejectUnauthenticated: reject });
      expect((await handleV2(req(), d)).status).toBe(404);
    }
    expect(reject).not.toHaveBeenCalled();
  });

  it("returns the auth rejection unchanged", async () => {
    const { deps: d, call } = deps({ rejectUnauthenticated: async () => new Response("no", { status: 401 }) });
    const res = await handleV2(req(), d);
    expect(res.status).toBe(401);
    expect(call.inputs).toEqual([]);
  });

  it("429s with Retry-After on a burst", async () => {
    const { deps: d } = deps({ burst: () => ({ allowed: false, retryAfterSec: 7 }) });
    const res = await handleV2(req(), d);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("7");
    expect(await res.json()).toMatchObject({ code: "rate_limited" });
  });

  it("413s an oversized body (declared or actual)", async () => {
    const { deps: d } = deps();
    expect((await handleV2(req(BODY, { "content-length": String(MAX_BODY_BYTES + 1) }), d)).status).toBe(413);
    const big = { ...BODY, history: [{ role: "user", text: "x".repeat(MAX_BODY_BYTES) }] };
    expect((await handleV2(req(big), d)).status).toBe(413);
  });

  it("400s malformed bodies", async () => {
    const { deps: d } = deps();
    for (const b of ["{not json", { ...BODY, turnId: "bad id!" }, { ...BODY, text: "   " }, { ...BODY, history: "x" }, { ...BODY, text: "a".repeat(1001) }]) {
      const res = await handleV2(req(b), d);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "bad_request" });
    }
  });

  it("401s when there is no account behind the session", async () => {
    const { deps: d } = deps({ userId: async () => null });
    expect((await handleV2(req(), d)).status).toBe(401);
  });

  it("over the live quota, runs the engine offline (no model client)", async () => {
    const { deps: d, call } = deps({ liveQuota: async () => ({ allowed: false }) });
    const res = await handleV2(req(), d);
    expect(res.status).toBe(200);
    await res.text();
    expect(call.opts).toEqual({ client: null, offlineReason: "quota" });
  });

  it("a failing quota check is treated as over quota", async () => {
    const { deps: d, call } = deps({ liveQuota: async () => Promise.reject(new Error("redis down")) });
    await (await handleV2(req(), d)).text();
    expect(call.opts).toEqual({ client: null, offlineReason: "quota" });
  });
});

describe("handleV2 stream", () => {
  it("streams engine events as SSE with the parsed input", async () => {
    const { deps: d, call } = deps();
    const res = await handleV2(req(), d);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await events(res)).toEqual(EVENTS);
    expect(call.opts).toEqual({});
    expect(call.inputs[0]).toMatchObject({ userId: "acc-1", conversationId: "conv-1", turnId: "turn-1", text: "Koliko stane vino?", spPlus: true, savedProductIds: ["a-1"] });
  });

  it("turns an engine crash into a generic server_error event", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps: d } = deps({}, EVENTS, 1);
    const evs = await events(await handleV2(req(), d));
    expect(evs[0]).toEqual(EVENTS[0]);
    expect(evs[1]).toMatchObject({ type: "error", code: "server_error" });
    expect(JSON.stringify(evs)).not.toContain("secret internal detail");
    expect(err.mock.calls.flat().join(" ")).not.toContain("secret internal detail");
    err.mockRestore();
  });
});

describe("parseBody", () => {
  it("uses a tapped choice label when text is empty, caps history and filters saved ids", () => {
    const b = parseBody({
      conversationId: "c",
      turnId: "t",
      text: "",
      uiEvent: { label: "Cenejše" },
      history: Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}` })),
      savedProductIds: ["ok-1", "not ok", 5],
      spPlus: "no",
    });
    expect(b?.text).toBe("Cenejše");
    expect(b?.history.length).toBe(24);
    expect(b?.history[0].text).toBe("m6");
    expect(b?.savedProductIds).toEqual(["ok-1"]);
    expect(b?.spPlus).toBe(false);
  });

  it("rejects bad history roles", () => {
    expect(parseBody({ ...BODY, history: [{ role: "system", text: "x" }] })).toBeNull();
  });
});

describe("probeV2", () => {
  it("is 404 when off, the auth response when signed out, otherwise enabled", async () => {
    expect((await probeV2({ env: {}, rejectUnauthenticated: async () => null })).status).toBe(404);
    expect((await probeV2({ env: ON, rejectUnauthenticated: async () => new Response(null, { status: 401 }) })).status).toBe(401);
    const ok = await probeV2({ env: ON, rejectUnauthenticated: async () => null });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ enabled: true });
  });
});
