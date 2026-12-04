import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine, type V2TurnTrace } from "@/lib/assistant/v2/engine";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import type { MessageBlock } from "@/lib/types";

// Engine-level repair path: real catalog tools, a scripted model (no network), fixed clock.

type Step = { text: string; stop: Anthropic.Message["stop_reason"] };

function scripted(steps: Step[]): ModelClient {
  return {
    messages: {
      stream() {
        const s = steps.shift() ?? { text: "", stop: "end_turn" as const };
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const content = s.text ? [{ type: "text", text: s.text, citations: null }] : [];
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: s.stop, stop_sequence: null, usage } as unknown as Anthropic.Message;
        let aborted = false;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
          if (s.text) {
            yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
            for (let i = 0; i < s.text.length; i += 9) {
              if (aborted) return;
              yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: s.text.slice(i, i + 9) } } as Anthropic.RawMessageStreamEvent;
            }
            yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          }
          yield { type: "message_delta", delta: { stop_reason: s.stop, stop_sequence: null }, usage: { output_tokens: 5 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => { aborted = true; } };
        return stream;
      },
    },
  };
}

async function turn(client: ModelClient, text: string, traces: V2TurnTrace[]) {
  const engine = createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: () => {}, onTrace: (t) => traces.push(t) });
  const out = { text: "", blocks: [] as MessageBlock[], done: null as Extract<EngineEvent, { type: "done" }> | null };
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text, history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00+01:00") }) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out.text += ev.text;
    else if (ev.type === "block") out.blocks.push(ev.block);
    else if (ev.type === "done") out.done = ev;
    expect(JSON.stringify(ev)).not.toContain("repairOutcome"); // diagnostics never go to the client
  }
  return out;
}

describe("V2 engine: repair path", () => {
  it("a cut-off repair is discarded; the composed answer follows the clean opening sentence", async () => {
    const traces: V2TurnTrace[] = [];
    const client = scripted([
      { text: "Poglejmo, kaj imamo. Mleko stane 9,87 €.", stop: "end_turn" },
      { text: "Mleko stane 1,", stop: "max_tokens" },
    ]);
    const out = await turn(client, "Koliko stane mleko?", traces);
    expect(out.done?.mode).toBe("fallback");
    expect(out.text.startsWith("Poglejmo, kaj imamo.")).toBe(true);
    expect(out.text).not.toContain("9,87");
    expect(out.text).not.toMatch(/Mleko stane 1,\s*$/);
    // the composed deterministic answer was appended: more than the opening sentence, with product cards
    expect(out.text.length).toBeGreaterThan("Poglejmo, kaj imamo. ".length + 20);
    expect(out.blocks.some((b) => b.type === "products")).toBe(true);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ turnId: "t0", mode: "fallback", fallbackReason: "rejected", repaired: true, repairOutcome: "max_tokens" });
    expect(traces[0].violatingSentences[0]).toContain("9,87");
    expect(traces[0].toolInputs[0]).toMatchObject({ name: "search_products" });
  });

  it("a clean repair stays live and is traced as ok", async () => {
    const traces: V2TurnTrace[] = [];
    const client = scripted([
      { text: "Mleko stane 9,87 €.", stop: "end_turn" },
      { text: "Za ceno mleka si oglej kartice spodaj.", stop: "end_turn" },
    ]);
    const out = await turn(client, "Koliko stane mleko?", traces);
    expect(out.done?.mode).toBe("live");
    expect(traces[0]).toMatchObject({ mode: "live", repaired: true, repairOutcome: "ok" });
  });

  it("the search prefetch drops greetings and filler from the query", async () => {
    const traces: V2TurnTrace[] = [];
    await turn(scripted([{ text: "Poglej kartice spodaj.", stop: "end_turn" }]), "Živjo, a imate jogurt brez laktoze do 2 €?", traces);
    const q = (traces[0].toolInputs.find((t) => t.name === "search_products")?.input as { query?: string } | undefined)?.query ?? "";
    expect(q).toMatch(/jogurt brez laktoze/);
    expect(q).not.toMatch(/živjo|imate/i);
  });

  it("a stretched greeting (»Zivjoo«) is small talk: nothing is looked up", async () => {
    for (const text of ["Zivjoo", "hejjj!", "Živjooo :)"]) {
      const traces: V2TurnTrace[] = [];
      await turn(scripted([{ text: "Živjo! Kako ti lahko pomagam?", stop: "end_turn" }]), text, traces);
      expect(traces[0].toolInputs, text).toEqual([]);
    }
  });

  it("a throwing trace sink never breaks the turn", async () => {
    const engine = createV2Engine({ client: scripted([{ text: "Živjo! Kako ti lahko pomagam?", stop: "end_turn" }]), sessionStore: new InMemorySessionStore(), log: () => {}, onTrace: () => { throw new Error("sink"); } });
    let done = false;
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text: "živjo", history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00+01:00") }) as AsyncIterable<EngineEvent>) if (ev.type === "done") done = true;
    expect(done).toBe(true);
  });
});
