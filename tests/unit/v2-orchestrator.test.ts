import { CATALOG_TOOLS } from "@/lib/assistant/v2/tools";
import { grammarWeight } from "@/lib/assistant/v2/tools/schema";
import { createUpdateSessionTool } from "@/lib/assistant/v2/sessionTool";
import { emptyState } from "@/lib/assistant/v2/state";
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent, ToolContext, ToolDefinition, ToolResult } from "@/lib/assistant/v2/contracts";
import { DEFAULT_BUDGET, type V2Budget } from "@/lib/assistant/v2/config";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { REFUSAL_TEXT, runOrchestrator, STRICT_GRAMMAR_LIMIT, STRICT_UNION_LIMIT, toApiSchema, toApiTools, type ModelClient, type ModelStream, type OrchestratorOutcome } from "@/lib/assistant/v2/orchestrator";

// ---------------------------------------------------------------- fake model client (no network)

type FakeBlock = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
type FakeResponse = { blocks: FakeBlock[]; stop_reason: Anthropic.Message["stop_reason"] } | { throws: Error };

const PID = "sopek-nageljnov-4426";
const OID = "offer-sopek-nageljnov-4426";

function fakeClient(script: FakeResponse[]) {
  const calls: Anthropic.MessageStreamParams[] = [];
  let aborts = 0;
  const client: ModelClient = {
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const next = script.shift();
        if (!next) throw new Error("script exhausted");
        if ("throws" in next) throw next.throws;
        const r = next;
        let aborted = false;
        const content = r.blocks.map((b) => (b.type === "text" ? { type: "text", text: b.text, citations: null } : { ...b }));
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: r.stop_reason, stop_sequence: null, usage } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [], usage: { ...usage, output_tokens: 0 } } } as unknown as Anthropic.RawMessageStreamEvent;
          for (const [index, b] of r.blocks.entries()) {
            if (aborted) return;
            if (b.type === "text") {
              yield { type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
              // stream in small chunks to exercise the sentence gate
              for (let i = 0; i < b.text.length; i += 7) {
                if (aborted) return;
                yield { type: "content_block_delta", index, delta: { type: "text_delta", text: b.text.slice(i, i + 7) } } as Anthropic.RawMessageStreamEvent;
              }
            } else {
              yield { type: "content_block_start", index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } } as unknown as Anthropic.RawMessageStreamEvent;
            }
            yield { type: "content_block_stop", index } as Anthropic.RawMessageStreamEvent;
          }
          yield { type: "message_delta", delta: { stop_reason: r.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = {
          [Symbol.asyncIterator]: () => events(),
          finalMessage: async () => message,
          abort: () => {
            aborted = true;
            aborts++;
          },
        };
        return stream;
      },
    },
  };
  return { client, calls, aborts: () => aborts };
}

// ---------------------------------------------------------------- fake tools

const priceResult = (): ToolResult<unknown> => ({
  ok: true,
  asOf: "2026-10-30",
  source: "test",
  data: { items: [{ productId: PID, offerId: OID, priceCents: 399 }] },
  facts: [{ kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" }],
  productIds: [PID],
  offerIds: [OID],
});

function tool(name: ToolDefinition["name"], run: ToolDefinition["run"]): ToolDefinition {
  return { name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: false }, parse: (raw) => ({ ok: true, value: raw }), run };
}

const ctx: ToolContext = { userId: "u1", conversationId: "c1", turnId: "t1", asOf: "2026-10-30", spPlus: false, savedProductIds: [] };

async function drive(client: ModelClient, opts: { tools?: ToolDefinition[]; budget?: Partial<V2Budget>; now?: () => number; startedAt?: number; existingLines?: { product_id: string; packs: number }[] | null; repairModel?: string } = {}) {
  const ledger = new TurnLedger("2026-10-30");
  const events: EngineEvent[] = [];
  const gen = runOrchestrator({
    client,
    model: "claude-haiku-5-5",
    budget: { ...DEFAULT_BUDGET, ...opts.budget },
    tools: opts.tools ?? [tool("search_products", () => priceResult())],
    toolCtx: ctx,
    ledger,
    system: [{ type: "text", text: "system" }],
    messages: [{ role: "user", content: "Koliko stane sopek nageljnov?" }],
    existingLines: opts.existingLines,
    repairModel: opts.repairModel,
    startedAt: opts.startedAt ?? Date.now(),
    now: opts.now,
  });
  let outcome: OrchestratorOutcome;
  for (;;) {
    const r = await gen.next();
    if (r.done) {
      outcome = r.value;
      break;
    }
    events.push(r.value);
  }
  const text = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
  return { outcome, events, text, ledger };
}

const toolUse = (id: string, input: unknown = { query: "nageljni" }, name = "search_products"): FakeBlock => ({ type: "tool_use", id, name, input });
const text = (t: string): FakeBlock => ({ type: "text", text: t });

// ---------------------------------------------------------------- tests

describe("runOrchestrator", () => {
  it("answers live without tools and streams validated text", async () => {
    const f = fakeClient([{ blocks: [text("Pozdravljeni! Kako vam lahko pomagam?")], stop_reason: "end_turn" }]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(out).toBe("Pozdravljeni! Kako vam lahko pomagam?");
    expect(outcome.released).toBe(out);
    expect(outcome.usage.iterations).toBe(1);
    expect(outcome.usage.inputTokens).toBeGreaterThanOrEqual(10);
    expect(f.calls).toHaveLength(1);
  });

  it("runs a tool, feeds the ledger and lets the model quote the tool's price", async () => {
    const f = fakeClient([
      { blocks: [toolUse("tu1")], stop_reason: "tool_use" },
      { blocks: [text(`Sopek nageljnov stane 3,99 €. ⟦products:${OID}|card⟧`)], stop_reason: "end_turn" },
    ]);
    const { outcome, events, text: out, ledger } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(out).toContain("3,99 €");
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "search_products", ok: true }));
    expect(events).toContainEqual({ type: "block", block: { type: "products", offerIds: [OID], layout: "card" } });
    expect(outcome.shown).toEqual([{ productId: PID, offerId: OID }]);
    expect(outcome.searches).toEqual([{ query: "nageljni", offset: 0, productIds: expect.any(Array) }]);
    expect(outcome.baskets).toEqual([]);
    expect(outcome.usage.toolCalls).toBe(1);
    expect(ledger.hasMoney(399)).toBe(true);
    // the second call carries the tool_result for tu1
    const last = f.calls[1].messages[f.calls[1].messages.length - 1];
    expect(JSON.stringify(last.content)).toContain("tu1");
  });

  it("price_basket gets the session list as existing_lines, replacing the model's", async () => {
    const seen: unknown[] = [];
    const f = fakeClient([
      { blocks: [toolUse("pb", { lines: [{ product_id: PID, packs: 1 }], existing_lines: [{ product_id: "fake", packs: 9 }] }, "price_basket")], stop_reason: "tool_use" },
      { blocks: [text("Izračunal sem košarico.")], stop_reason: "end_turn" },
    ]);
    const tools = [
      tool("price_basket", (v) => {
        seen.push(v);
        return priceResult();
      }),
    ];
    await drive(f.client, { tools, existingLines: [{ product_id: "p1", packs: 2 }] });
    expect(seen).toEqual([{ lines: [{ product_id: PID, packs: 1 }], existing_lines: [{ product_id: "p1", packs: 2 }] }]);
  });

  it("runs a tool on its raw input, not on parse()'s output (get_active_offers without scope succeeds)", async () => {
    // Root cause: run() re-parses its input, and get_active_offers' zod turns a missing scope into "auto", which its own
    // schema rejects, so every offers call without a scope failed as invalid_input.
    const offers = CATALOG_TOOLS.find((t) => t.name === "get_active_offers")!;
    const raw = { category: '""', banner: "all", sort: "discount", include_restricted: true, limit: 3, offset: 0 };
    const f = fakeClient([
      { blocks: [toolUse("ao", raw, "get_active_offers")], stop_reason: "tool_use" },
      { blocks: [text("Tu so akcije.")], stop_reason: "end_turn" },
    ]);
    const { outcome, events } = await drive(f.client, { tools: [offers] });
    expect(events).toContainEqual(expect.objectContaining({ type: "tool", name: "get_active_offers", ok: true }));
    expect(outcome.trace.toolErrors).toEqual([]);
  });

  it("update_session parses its raw input itself (missing keys are null)", async () => {
    let state = emptyState();
    const session = createUpdateSessionTool({ get: () => state, set: (s) => (state = s) });
    const f = fakeClient([
      { blocks: [toolUse("us", { budget_eur: 2 }, "update_session"), toolUse("bad", { budget_eur: "dva" }, "update_session")], stop_reason: "tool_use" },
      { blocks: [text("Upošteval bom proračun.")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client, { tools: [session as ToolDefinition] });
    expect(state.constraints.budgetCents).toBe(200);
    expect(outcome.trace.toolErrors).toEqual(["update_session:invalid_input"]);
  });

  it("returns invalid_input for an unknown tool and unavailable for a throwing tool", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a", {}, "nope_tool"), toolUse("b", {}, "get_product_details")], stop_reason: "tool_use" },
      { blocks: [text("Žal tega ne najdem.")], stop_reason: "end_turn" },
    ]);
    const tools = [
      tool("get_product_details", () => {
        throw new Error("boom");
      }),
    ];
    const { outcome } = await drive(f.client, { tools });
    expect(outcome.status).toBe("live");
    expect(outcome.trace.toolErrors).toEqual(expect.arrayContaining(["nope_tool:invalid_input", "get_product_details:unavailable"]));
    const results = JSON.stringify(f.calls[1].messages[f.calls[1].messages.length - 1].content);
    expect(results).toContain("invalid_input");
    expect(results).toContain("unavailable");
  });

  it("refuses tool calls beyond maxToolCalls with conflict and no tool event", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a"), toolUse("b"), toolUse("c")], stop_reason: "tool_use" },
      { blocks: [text("Tukaj je rezultat.")], stop_reason: "end_turn" },
    ]);
    const { outcome, events } = await drive(f.client, { budget: { maxToolCalls: 2 } });
    expect(events.filter((e) => e.type === "tool")).toHaveLength(2);
    expect(outcome.usage.toolCalls).toBe(2);
    expect(JSON.stringify(f.calls[1].messages[f.calls[1].messages.length - 1].content)).toContain("conflict");
    // the budget is spent: the next call must not offer tools
    expect(f.calls[1].tool_choice).toEqual({ type: "none" });
  });

  it("forces tool_choice none on the last iteration and falls back to timeout when iterations run out silently", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [toolUse("b")], stop_reason: "tool_use" },
    ]);
    const { outcome } = await drive(f.client, { budget: { maxIterations: 2 } });
    expect(f.calls[0].tool_choice).not.toEqual({ type: "none" });
    expect(f.calls[1].tool_choice).toEqual({ type: "none" });
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("timeout");
  });

  it("emits the refusal text on stop_reason refusal", async () => {
    const f = fakeClient([{ blocks: [], stop_reason: "refusal" }]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.refusal).toBe(true);
    expect(out).toBe(REFUSAL_TEXT);
  });

  it("degrades to unavailable when max_tokens hits before anything was released", async () => {
    const f = fakeClient([{ blocks: [], stop_reason: "max_tokens" }]);
    const { outcome } = await drive(f.client);
    expect(outcome.trace.truncated).toBe(true);
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("unavailable");
  });

  it("keeps released text when max_tokens hits mid-answer", async () => {
    const f = fakeClient([{ blocks: [text("Prvi stavek je tukaj. Drugi")], stop_reason: "max_tokens" }]);
    const { outcome } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.truncated).toBe(true);
    expect(outcome.released).toContain("Prvi stavek je tukaj.");
  });

  it("drops only the sentence with an unverified price, keeps the rest and repairs the missing price once", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Našel sem sopek. Stane 2,49 €. Več ne vem.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(f.aborts()).toBe(0);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.repaired).toBe(true);
    expect(outcome.trace.repairs).toBe(1);
    expect(outcome.trace.violations[0]).toContain("2,49");
    expect(out).toContain("Našel sem sopek.");
    expect(out).toContain("Več ne vem.");
    expect(out).toContain("3,99 €");
    expect(out).not.toContain("2,49");
    const repair = f.calls[2];
    expect(repair.tool_choice).toEqual({ type: "none" });
    expect(repair.max_tokens).toBe(DEFAULT_BUDGET.repairMaxTokens);
    expect(outcome.trace.stopReasons).toContain("repair:end_turn");
  });

  it("the repair call runs at low effort with more room than a loop call (thinking counts toward max_tokens)", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Našel sem sopek. Stane 2,49 €. Več ne vem.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    await drive(f.client);
    const cfg = (c: unknown) => (c as { output_config?: { effort?: string } }).output_config;
    expect(cfg(f.calls[0])).toBeUndefined();
    expect(cfg(f.calls[2])).toEqual({ effort: "low" });
    expect(DEFAULT_BUDGET.repairMaxTokens).toBeGreaterThan(DEFAULT_BUDGET.maxTokens);
  });

  it("S5 Change 8: the repair call runs on repairModel and tokens are split by model", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Našel sem sopek. Stane 2,49 €. Več ne vem.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client, { repairModel: "claude-sonnet-5-5" });
    expect(f.calls.map((c) => c.model)).toEqual(["claude-haiku-5-5", "claude-haiku-5-5", "claude-sonnet-5-5"]);
    const by = outcome.usage.byModel!;
    expect(Object.keys(by).sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(by["claude-haiku-5-5"].inputTokens).toBe(20);
    expect(by["claude-sonnet-5-5"].inputTokens).toBe(10);
    expect(by["claude-haiku-5-5"].inputTokens + by["claude-sonnet-5-5"].inputTokens).toBe(outcome.usage.inputTokens);
  });

  it("without repairModel every call stays on the loop model", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Našel sem sopek. Stane 2,49 €. Več ne vem.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client);
    expect(new Set(f.calls.map((c) => c.model))).toEqual(new Set(["claude-haiku-5-5"]));
    expect(Object.keys(outcome.usage.byModel!)).toEqual(["claude-haiku-5-5"]);
  });

  it("falls back to rejected when both repairs also violate", async () => {
    const f = fakeClient([
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 2,22 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,33 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("rejected");
    expect(outcome.trace.repairs).toBe(2);
    expect(out).toBe("");
    expect(outcome.trace.violations.some((v) => v.startsWith("repair"))).toBe(true);
    // the second repair is told about every removed sentence, the first repair's included
    const second = JSON.stringify(f.calls[2].messages);
    expect(second).toContain("1,11");
    expect(second).toContain("2,22");
  });

  it("accepts a second repair when the first one violates again", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 2,22 €.")], stop_reason: "end_turn" },
      { blocks: [text("Sopek stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.repairs).toBe(2);
    expect(outcome.trace.repairOutcome).toBe("ok");
    expect(out).toBe("Sopek stane 3,99 €.");
  });

  it("skips the second repair when the deadline is close", async () => {
    let t = 0;
    const f = fakeClient([
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 2,22 €.")], stop_reason: "end_turn" },
    ]);
    // every model call takes 9 s of the 20 s deadline
    const client: ModelClient = { messages: { stream: (p, o) => ((t += 9000), f.client.messages.stream(p, o)) } };
    const { outcome } = await drive(client, { startedAt: 0, now: () => t });
    expect(outcome.trace.repairs).toBe(1);
    expect(outcome.reason).toBe("rejected");
  });

  it("does not repair a substantive answer that only lost a non-price sentence", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Sopek nageljnov stane 3,99 €. V paketu je 750 g cvetja. Lep pozdrav!")], stop_reason: "end_turn" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.repaired).toBe(false);
    expect(outcome.trace.violations[0]).toContain("750 g");
    expect(out).toBe("Sopek nageljnov stane 3,99 €. Lep pozdrav!");
    expect(f.calls).toHaveLength(2);
  });

  it("falls back to rejected when the repair releases nothing (max_tokens before any sentence)", async () => {
    const f = fakeClient([
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [], stop_reason: "max_tokens" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.trace.repaired).toBe(true);
    expect(outcome.trace.stopReasons).toContain("repair:max_tokens");
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("rejected");
    expect(out).toBe("");
  });

  it("discards a repair cut off by max_tokens: nothing of it is released and the turn falls back", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Našel sem sopek. Stane 2,49 €.")], stop_reason: "end_turn" },
      { blocks: [text("Sopek nageljnov stane 3,99 €. Na voljo je v")], stop_reason: "max_tokens" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.trace.repaired).toBe(true);
    expect(outcome.trace.repairOutcome).toBe("max_tokens");
    expect(outcome.trace.stopReasons).toContain("repair:max_tokens");
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("rejected");
    // only the clean pre-violation prefix was released; the cut-off repair never reached the user
    expect(out).toBe("Našel sem sopek. ");
    expect(out).not.toContain("3,99");
    expect(outcome.trace.violatingSentences[0]).toContain("2,49");
  });

  it("discards an empty repair (end_turn without text) and falls back", async () => {
    const f = fakeClient([
      { blocks: [text("Uvod. Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [text("   ")], stop_reason: "end_turn" },
      { blocks: [text("   ")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client);
    expect(outcome.trace.repairOutcome).toBe("empty");
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("rejected");
  });

  it("discards a refused repair and falls back", async () => {
    const f = fakeClient([
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [], stop_reason: "refusal" },
    ]);
    const { outcome, text: out } = await drive(f.client);
    expect(outcome.trace.repairOutcome).toBe("refusal");
    expect(outcome.status).toBe("fallback");
    expect(out).not.toContain(REFUSAL_TEXT);
  });

  it("marks a violating repair as violation and records both sentences", async () => {
    const f = fakeClient([
      { blocks: [text("Stane 1,11 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 2,22 €.")], stop_reason: "end_turn" },
      { blocks: [text("Stane 3,33 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client);
    expect(outcome.trace.repairOutcome).toBe("violation");
    expect(outcome.trace.violatingSentences).toHaveLength(3);
    expect(outcome.trace.violatingSentences[1]).toMatch(/^repair: /);
  });

  it("records ok for a clean repair and the model's tool inputs in order", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a", { query: "nageljni" })], stop_reason: "tool_use" },
      { blocks: [text("Stane 2,49 €.")], stop_reason: "end_turn" },
      { blocks: [text("Sopek stane 3,99 €.")], stop_reason: "end_turn" },
    ]);
    const { outcome } = await drive(f.client);
    expect(outcome.status).toBe("live");
    expect(outcome.trace.repairOutcome).toBe("ok");
    expect(outcome.trace.toolInputs).toEqual([{ name: "search_products", input: { query: "nageljni" }, ok: true }]);
  });

  it("falls back to unavailable when the model ends its turn with no text and no cards", async () => {
    const f = fakeClient([{ blocks: [], stop_reason: "end_turn" }]);
    const { outcome } = await drive(f.client);
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("unavailable");
  });

  it("falls back to timeout when the deadline has already passed", async () => {
    const f = fakeClient([{ blocks: [text("Živjo.")], stop_reason: "end_turn" }]);
    const t0 = 1_000_000;
    const { outcome } = await drive(f.client, { startedAt: t0, now: () => t0 + DEFAULT_BUDGET.deadlineMs + 1 });
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("timeout");
    expect(f.calls).toHaveLength(0);
  });

  it("maps a model error to unavailable without leaking it", async () => {
    const err = new Error("secret internals");
    err.name = "APIConnectionError";
    const f = fakeClient([{ throws: err }]);
    const { outcome, events } = await drive(f.client);
    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toBe("unavailable");
    // The server-side trace keeps the error name and message for diagnosis; the client events never see it.
    expect(outcome.trace.toolErrors).toContain("model:APIConnectionError:secret internals");
    expect(JSON.stringify(events)).not.toContain("secret internals");
  });

  it("keeps the HTTP status of an API error in the trace and masks a key", async () => {
    const err = Object.assign(new Error("400 compiled grammar is too large sk-ant-abc123"), { name: "BadRequestError", status: 400 });
    const f = fakeClient([{ throws: err }]);
    const { outcome } = await drive(f.client);
    expect(outcome.reason).toBe("unavailable");
    expect(outcome.trace.toolErrors[0]).toBe("model:BadRequestError:400:400 compiled grammar is too large [key]");
  });

  it("turns dates in a tool error hint into date facts", async () => {
    const f = fakeClient([
      { blocks: [toolUse("a")], stop_reason: "tool_use" },
      { blocks: [text("Novi katalog začne veljati 4. 11. 2026.")], stop_reason: "end_turn" },
    ]);
    const tools = [tool("search_products", () => ({ ok: false, asOf: "2026-10-30", code: "not_found", message: "ni zadetkov", hint: { next_catalog: { valid_from: "2026-11-04" } } }))];
    const { outcome } = await drive(f.client, { tools });
    expect(outcome.status).toBe("live");
    expect(outcome.trace.repaired).toBe(false);
    expect(outcome.trace.toolErrors).toContain("search_products:not_found");
  });
});

describe("toApiSchema", () => {
  it("rewrites nullable enums to anyOf (the API rejects type arrays with enum) and keeps the rest", () => {
    const schema = {
      type: "object",
      properties: {
        banner: { type: ["string", "null"], enum: ["spar", "interspar", null], description: "Trgovina." },
        q: { type: ["string", "null"], description: "Iskalni niz." },
        kinds: { type: "array", items: { type: ["string", "null"], enum: ["a", null] } },
        fixed: { type: "string", enum: ["x", "y"] },
      },
      required: ["banner", "q", "kinds", "fixed"],
      additionalProperties: false,
    };
    const out = toApiSchema(schema) as { properties: Record<string, unknown> };
    expect(out.properties.banner).toEqual({ description: "Trgovina.", anyOf: [{ type: "string", enum: ["spar", "interspar"] }, { type: "null" }] });
    expect(out.properties.q).toEqual(schema.properties.q);
    expect(out.properties.kinds).toEqual({ type: "array", items: { anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }] } });
    expect(out.properties.fixed).toEqual(schema.properties.fixed);
    expect(schema.properties.banner.enum).toContain(null); // input not mutated
  });
});

describe("toApiTools", () => {
  it("keeps strict on tools in order while the union budget lasts", () => {
    const nullable = (n: number) => ({
      type: "object",
      properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, { type: ["string", "null"] }])),
      required: Array.from({ length: n }, (_, i) => `p${i}`),
      additionalProperties: false,
    });
    const def = (name: string, n: number) => ({ name, description: name, inputSchema: nullable(n) }) as unknown as ToolDefinition;
    const out = toApiTools([def("a", 10), def("b", 0), def("c", 7), def("d", STRICT_UNION_LIMIT - 10)]);
    expect(out.map((t) => [t.name, t.strict])).toEqual([["a", true], ["b", true], ["c", false], ["d", true]]);
  });

  it("sends a strict-incompatible schema non-strict", () => {
    const loose = { name: "x", description: "x", inputSchema: { type: "object", properties: { a: { type: "string" } }, required: [], additionalProperties: false } } as unknown as ToolDefinition;
    expect(toApiTools([loose])[0].strict).toBe(false);
  });

  it("all eight catalog tools plus update_session go strict", () => {
    const session = createUpdateSessionTool({ get: () => emptyState(), set: () => {} }) as unknown as ToolDefinition;
    const out = toApiTools([...CATALOG_TOOLS, session]);
    expect(out.length).toBe(9);
    expect(out.every((t) => t.strict)).toBe(true);
    // The strict set as sent stays within the grammar size the API compiles.
    const strictWeight = out.filter((t) => t.strict).reduce((a, t) => a + grammarWeight(t.input_schema), 0);
    expect(strictWeight).toBeLessThanOrEqual(STRICT_GRAMMAR_LIMIT);
  });

  it("sends a tool non-strict when the grammar budget is spent, instead of a request the API rejects", () => {
    const props = (n: number) => ({
      type: "object",
      properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, { type: "integer" }])),
      required: Array.from({ length: n }, (_, i) => `p${i}`),
      additionalProperties: false,
    });
    const def = (name: string, n: number) => ({ name, description: name, inputSchema: props(n) }) as unknown as ToolDefinition;
    const out = toApiTools([def("a", STRICT_GRAMMAR_LIMIT - 5), def("b", 6), def("c", 5)]);
    expect(out.map((t) => [t.name, t.strict])).toEqual([["a", true], ["b", false], ["c", true]]);
  });
});
