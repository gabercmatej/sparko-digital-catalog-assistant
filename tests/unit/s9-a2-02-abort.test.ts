/**
 * S9 A2-02 (F-11 / CH-4): the browser going away aborts the V2 model call in flight, for the legacy (production)
 * engine too. Mock inference only: the fake client never touches the network.
 *  - orchestrator: the caller's signal is linked into the per-call controller; an abort cancels the stream within one
 *    tick, usage already reported is still accounted, and no further model call starts.
 *  - handler: the legacy engine's input now carries the turn's abort signal, and aborting the request fires it.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatEngine, EngineEvent, EngineTurnInput, ToolContext, ToolDefinition, ToolResult } from "@/lib/assistant/v2/contracts";
import { DEFAULT_BUDGET } from "@/lib/assistant/v2/config";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState } from "@/lib/assistant/v2/state";
import { runOrchestrator, type ModelClient, type ModelStream, type OrchestratorOutcome } from "@/lib/assistant/v2/orchestrator";
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * A fake client. Each call either answers with one tool_use (script "tool") or hangs after message_start until its own
 * signal fires (script "hang"), then rejects like the SDK does on abort.
 */
function fakeClient(script: ("tool" | "hang")[]) {
  const signals: AbortSignal[] = [];
  const client: ModelClient = {
    messages: {
      stream(_params: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }) {
        const kind = script.shift();
        if (!kind) throw new Error("script exhausted");
        const signal = options?.signal;
        if (!signal) throw new Error("no signal passed to the model call");
        signals.push(signal);
        const usage = { input_tokens: 100, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const toolMsg = {
          id: "m",
          type: "message",
          role: "assistant",
          model: "fake",
          content: [{ type: "tool_use", id: "tu1", name: "search_products", input: { query: "mleko" } }],
          stop_reason: "tool_use",
          stop_sequence: null,
          usage,
        } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...toolMsg, content: [], usage } } as unknown as Anthropic.RawMessageStreamEvent;
          if (kind === "hang") {
            await new Promise<void>((_resolve, reject) => {
              const fail = () => reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
              if (signal!.aborted) fail();
              else signal!.addEventListener("abort", fail, { once: true });
            });
          }
          yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu1", name: "search_products", input: {} } } as unknown as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = {
          [Symbol.asyncIterator]: () => events(),
          finalMessage: async () => toolMsg,
          abort: () => undefined,
        };
        return stream;
      },
    },
  };
  return { client, signals, remaining: () => script.length };
}

const ctx: ToolContext = { userId: "u1", conversationId: "c1", asOf: "2026-10-30", state: emptyState() } as unknown as ToolContext;

function searchTool(onRun?: () => Promise<void> | void): ToolDefinition {
  const result: ToolResult<unknown> = { ok: true, asOf: "2026-10-30", source: "test", data: { items: [] }, facts: [], productIds: [], offerIds: [] };
  return {
    name: "search_products",
    description: "search",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    parse: (raw: unknown) => ({ ok: true as const, value: raw }),
    run: async () => {
      await onRun?.();
      return result;
    },
  } as unknown as ToolDefinition;
}

function start(client: ModelClient, signal: AbortSignal, tools: ToolDefinition[] = [searchTool()]) {
  const gen = runOrchestrator({
    client,
    model: "claude-haiku-5-5",
    budget: DEFAULT_BUDGET,
    tools,
    toolCtx: ctx,
    ledger: new TurnLedger("2026-10-30"),
    system: [{ type: "text", text: "system" }],
    messages: [{ role: "user", content: "mleko" }],
    startedAt: Date.now(),
    signal,
  });
  const done = (async () => {
    const events: EngineEvent[] = [];
    for (;;) {
      const r = await gen.next();
      if (r.done) return { outcome: r.value as OrchestratorOutcome, events };
      events.push(r.value);
    }
  })();
  return done;
}

describe("S9 A2-02 orchestrator: caller signal aborts the model call", () => {
  it("an outer abort cancels the stream in flight within one tick; no further call; usage still accounted", async () => {
    const f = fakeClient(["hang", "tool"]);
    const outer = new AbortController();
    const run = start(f.client, outer.signal);
    await tick();
    expect(f.signals).toHaveLength(1);
    expect(f.signals[0].aborted).toBe(false);
    outer.abort();
    expect(f.signals[0].aborted).toBe(true); // linked synchronously
    const { outcome } = await run;
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("timeout");
    expect(f.signals).toHaveLength(1);
    expect(f.remaining()).toBe(1); // the second scripted call never started
    expect(outcome.usage.inputTokens).toBe(100); // message_start usage of the aborted call is counted
  });

  it("an already-aborted signal makes no model call at all", async () => {
    const f = fakeClient(["tool"]);
    const outer = new AbortController();
    outer.abort();
    const { outcome } = await start(f.client, outer.signal);
    expect(f.signals).toHaveLength(0);
    expect(outcome).toMatchObject({ status: "fallback", reason: "timeout" });
  });

  it("an abort while a tool runs stops before the next model call", async () => {
    const f = fakeClient(["tool", "tool"]);
    const outer = new AbortController();
    const { outcome } = await start(f.client, outer.signal, [searchTool(() => outer.abort())]);
    expect(f.signals).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "fallback", reason: "timeout" });
  });

  it("without a caller signal nothing changes (the per-call controller still gets its own signal)", async () => {
    const f = fakeClient(["tool"]);
    const gen = runOrchestrator({
      client: f.client,
      model: "claude-haiku-5-5",
      budget: { ...DEFAULT_BUDGET, maxIterations: 1 },
      tools: [searchTool()],
      toolCtx: ctx,
      ledger: new TurnLedger("2026-10-30"),
      system: [{ type: "text", text: "system" }],
      messages: [{ role: "user", content: "mleko" }],
      startedAt: Date.now(),
    });
    for (;;) if ((await gen.next()).done) break;
    expect(f.signals).toHaveLength(1);
    expect(f.signals[0].aborted).toBe(false);
  });
});

describe("S9 A2-02 handler: the legacy engine receives the turn's abort signal", () => {
  it("legacy input carries a signal that fires when the request is aborted", async () => {
    const seen: EngineTurnInput[] = [];
    const engine: ChatEngine = {
      id: "v2",
      async *run(input) {
        seen.push(input);
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) resolve();
          else input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "done", mode: "fallback", contextProductIds: [] } as unknown as EngineEvent;
      },
    };
    const deps: V2Deps = {
      env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development" },
      rejectUnauthenticated: async () => null,
      account: async () => ({ id: "acc-1", username: "Ana", role: "reviewer" }),
      burst: () => ({ allowed: true }),
      liveQuota: async () => ({ allowed: true }),
      engine: () => engine,
    };
    const ac = new AbortController();
    const res = await handleV2(
      new Request("http://localhost/api/chat/v2", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
        body: JSON.stringify({ conversationId: "conv-1", turnId: "turn-1", text: "mleko", history: [] }),
        signal: ac.signal,
      }),
      deps,
      { heartbeatMs: 1000 },
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = reader.read();
    await tick();
    expect(seen).toHaveLength(1);
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    expect("personalHints" in seen[0]).toBe(false);
    expect(seen[0].signal!.aborted).toBe(false);
    ac.abort();
    expect(seen[0].signal!.aborted).toBe(true);
    await first.catch(() => undefined);
  });
});

describe("S9 A2-02 legacy engine end to end (fake client, fixture-free prompt)", () => {
  it("the engine passes the turn signal to its model call; an abort ends the turn without a further model call", async () => {
    const f = fakeClient(["hang", "tool", "tool"]);
    const engine = createV2Engine({ client: f.client, sessionStore: new InMemorySessionStore(), log: () => {} });
    const ac = new AbortController();
    const events: EngineEvent[] = [];
    const run = (async () => {
      for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t1", text: "Kaj je v akciji za mleko?", history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00Z"), signal: ac.signal })) {
        events.push(ev);
      }
    })();
    for (let i = 0; i < 200 && f.signals.length === 0; i++) await tick();
    expect(f.signals).toHaveLength(1);
    ac.abort();
    expect(f.signals[0].aborted).toBe(true);
    await run;
    expect(f.signals).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });
});
