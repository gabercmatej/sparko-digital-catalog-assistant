/**
 * Browser SSE allowlist for /api/chat/v2 (src/app/api/chat/v2/browserEvents.ts): `done.usage` and `tool` events stay
 * server-side, and any field the engine adds later is dropped unless it is added to the allowlist on purpose.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { parseSse } from "@/lib/assistant/v2/stream";
import { toBrowserEvent, toBrowserSse } from "@/app/api/chat/v2/browserEvents";
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";

/** The only keys the browser may ever see, per event type. Changing this list is a deliberate security decision. */
const ALLOWED: Record<string, string[]> = {
  status: ["type", "text"],
  text_delta: ["type", "text"],
  block: ["type", "block"],
  action: ["type", "action"],
  done: ["type", "mode", "notice", "contextProductIds", "catalogMode", "archive", "pipeline"],
  error: ["type", "code", "message"],
  receipt: ["type", "op", "applied", "lineCount", "packCount", "lines"],
};
const ALLOWED_ARCHIVE = ["validFrom", "validTo", "catalogIds"];

function assertAllowed(e: Record<string, unknown>) {
  expect(Object.keys(ALLOWED), `event type ${String(e.type)} must not reach the browser`).toContain(e.type);
  for (const k of Object.keys(e)) expect(ALLOWED[e.type as string], `${String(e.type)}.${k} leaked`).toContain(k);
  if (e.type === "done" && e.archive) for (const k of Object.keys(e.archive as object)) expect(ALLOWED_ARCHIVE).toContain(k);
}

const USAGE = { model: "claude-secret-model", inputTokens: 1234, outputTokens: 56, cacheReadTokens: 7, cacheWriteTokens: 8, iterations: 3, toolCalls: 2, ms: 999 };
const EXTRA = { internal: "x", trace: { prompt: "system" }, costUsd: 0.01 };

/** One event of every engine type, each with extra fields a future engine might add. */
const SAMPLES = [
  { type: "status", text: "Iščem v katalogu", ...EXTRA },
  { type: "text_delta", text: "Mleko stane 0,99 €.", ...EXTRA },
  { type: "block", block: { type: "notice", text: "x" }, shown: [{ productId: "p", offerId: "o" }], ...EXTRA },
  { type: "action", action: { type: "open_leaflet", catalogId: "c", page: 1 }, ...EXTRA },
  { type: "tool", name: "search_products", ok: true, ms: 42 },
  {
    type: "done",
    mode: "live",
    contextProductIds: ["p1"],
    usage: USAGE,
    catalogMode: "archive",
    archive: { validFrom: "2026-10-28", validTo: "2026-11-10", catalogIds: ["c1"], debug: "x" },
    ...EXTRA,
  },
  { type: "error", code: "server_error", message: "Napaka.", stack: "Error at engine.ts:1", ...EXTRA },
] as unknown as EngineEvent[];

describe("toBrowserEvent allowlist", () => {
  it("drops tool events and unknown types entirely", () => {
    expect(toBrowserEvent({ type: "tool", name: "search_products", ok: true, ms: 12 })).toBeNull();
    expect(toBrowserSse({ type: "tool", name: "price_basket", ok: false, ms: 3 })).toBe("");
    expect(toBrowserEvent({ type: "debug_trace", prompt: "system" } as unknown as EngineEvent)).toBeNull();
  });

  it("forwards only allowlisted fields for every engine event type, whatever the engine adds", () => {
    for (const s of SAMPLES) {
      const out = toBrowserEvent(s);
      if (s.type === "tool") continue;
      expect(out).not.toBeNull();
      assertAllowed(out as unknown as Record<string, unknown>);
    }
    const done = toBrowserEvent(SAMPLES.find((s) => s.type === "done")!)!;
    expect(done).toEqual({ type: "done", mode: "live", contextProductIds: ["p1"], catalogMode: "archive", archive: { validFrom: "2026-10-28", validTo: "2026-11-10", catalogIds: ["c1"] } });
    const frame = SAMPLES.map(toBrowserSse).join("");
    for (const secret of ["usage", "claude-secret-model", "inputTokens", "iterations", "search_products", "costUsd", "stack", "trace", "shown"]) {
      expect(frame).not.toContain(secret);
    }
  });

  it("keeps the payload the chat UI needs unchanged", () => {
    expect(toBrowserEvent({ type: "text_delta", text: "Ja." })).toEqual({ type: "text_delta", text: "Ja." });
    expect(toBrowserEvent({ type: "done", mode: "fallback", notice: "n", contextProductIds: [] })).toEqual({ type: "done", mode: "fallback", notice: "n", contextProductIds: [] });
  });

  it("receipts: only op, applied, list size after and the touched lines reach the browser (R4)", () => {
    const receipt = {
      opId: "t-1:0",
      turnId: "t-1",
      op: "add",
      applied: true,
      reason: "internal reason text",
      before: { lineCount: 1, packCount: 1, sha: "beforesha" },
      after: { lineCount: 2, packCount: 3, sha: "aftersha" },
      lines: [{ productId: "p-mleko", packs: 2, offerId: "o-secret" }],
      ...EXTRA,
    };
    const out = toBrowserEvent({ type: "receipt", receipt, ...EXTRA } as unknown as EngineEvent)!;
    expect(out).toEqual({ type: "receipt", op: "add", applied: true, lineCount: 2, packCount: 3, lines: [{ productId: "p-mleko", packs: 2 }] });
    assertAllowed(out as unknown as Record<string, unknown>);
    const frame = toBrowserSse({ type: "receipt", receipt } as unknown as EngineEvent);
    expect(frame.startsWith("event: receipt\n")).toBe(true);
    for (const secret of ["t-1", "beforesha", "aftersha", "internal reason", "o-secret", "costUsd", "trace"]) expect(frame).not.toContain(secret);
    // A refused op is forwarded as not applied; malformed receipts are dropped.
    expect(toBrowserEvent({ type: "receipt", receipt: { ...receipt, applied: false } } as unknown as EngineEvent)).toMatchObject({ applied: false });
    expect(toBrowserEvent({ type: "receipt", receipt: { ...receipt, op: "drop_table" } } as unknown as EngineEvent)).toBeNull();
    expect(toBrowserEvent({ type: "receipt" } as unknown as EngineEvent)).toBeNull();
    const many = Array.from({ length: 250 }, (_, i) => ({ productId: `p${i}`, packs: 1 }));
    expect((toBrowserEvent({ type: "receipt", receipt: { ...receipt, lines: many } } as unknown as EngineEvent) as { lines: unknown[] }).lines).toHaveLength(100);
  });

  it("forwards only the pipeline label from the core engine's extra fields; fact ids stay server-side; malformed receipts are dropped", () => {
    const done = toBrowserEvent({ type: "done", mode: "live", contextProductIds: [], pipeline: "core", factIds: ["f1", "f2"] } as EngineEvent)!;
    expect(done).toEqual({ type: "done", mode: "live", contextProductIds: [], pipeline: "core" });
    const odd = toBrowserEvent({ type: "done", mode: "live", contextProductIds: [], pipeline: "anything-else" } as unknown as EngineEvent)!;
    expect(odd).toEqual({ type: "done", mode: "live", contextProductIds: [] });
    expect(toBrowserEvent({ type: "receipt", receipt: { op: 0, applied: true } } as unknown as EngineEvent)).toBeNull();
  });
});

describe("handleV2 browser stream", () => {
  afterEach(() => vi.restoreAllMocks());
  const base = (engine: V2Deps["engine"]): V2Deps => ({
    env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development" },
    rejectUnauthenticated: async () => null,
    account: async () => ({ id: "acc-1", username: "Ana", role: "admin" }),
    burst: () => ({ allowed: true }),
    liveQuota: async () => ({ allowed: true }),
    engine,
  });
  const request = (text: string) =>
    new Request("http://localhost/api/chat/v2", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" }, body: JSON.stringify({ conversationId: "c1", turnId: "t1", text }) });

  it("keeps usage and tool events out of the stream and logs the tool events on the server", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const res = await handleV2(
      request("Mleko?"),
      base(() => ({
        id: "v2",
        async *run() {
          yield* SAMPLES.filter((s) => s.type !== "error");
        },
      })),
    );
    const body = await res.text();
    const { events } = parseSse(body);
    expect(events.map((e) => e.type)).toEqual(["status", "text_delta", "block", "action", "done"]);
    for (const e of events) assertAllowed(e as unknown as Record<string, unknown>);
    expect(body).not.toContain("claude-secret-model");
    expect(body).not.toContain("search_products");
    expect(info.mock.calls.flat().join("\n")).toContain("tool_events=search_products:ok:42");
  });

  it("every frame of a real (offline) engine turn passes the allowlist", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const engine = () => createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
    for (const text of ["Koliko stane mleko?", "Kaj je ta teden najbolj znižano?"]) {
      const body = await (await handleV2(request(text), base(engine))).text();
      const { events } = parseSse(body);
      expect(events.at(-1)?.type).toBe("done");
      for (const e of events) assertAllowed(e as unknown as Record<string, unknown>);
      expect(body).not.toMatch(/"usage"|"type":"tool"|"ms":|inputTokens/);
    }
  });
});
