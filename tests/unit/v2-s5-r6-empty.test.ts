import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine, type V2TurnTrace } from "@/lib/assistant/v2/engine";
import { actionProductLabel, actionsDoneText } from "@/lib/assistant/v2/fallback";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { getProduct } from "@/lib/catalog";
import type { ChatAction, MessageBlock } from "@/lib/types";

// R6-2: a turn never ends with empty user-visible text. r2 o-mleko-chain~colloq t5: the model answered with
// directives only (⟦products⟧⟦save⟧, no prose): the product was saved and its card shown, the text was "".

const KISLO = "kislo-mleko-zelene-doline-3-2-180g-4426";
const OCT30 = "2026-10-30T10:00:00+01:00";

describe("R6-2 actionsDoneText: the confirmation comes from the action + catalog name, never a price", () => {
  it("save of the colloq t5 product", () => {
    const p = getProduct(KISLO);
    expect(p).toBeTruthy();
    const text = actionsDoneText([{ type: "save", productId: KISLO }], getProduct);
    expect(text).toBe(`${actionProductLabel(p!)} sem dodal v Moj katalog.`);
    expect(text).toMatch(/^Kislo mleko 3,2 % m\. m\./);
    expect(text).toMatch(/Zelene Doline/i);
    expect(text).not.toMatch(/€|\d+,\d{2}\s*€/);
  });

  it("label: pack and brand are added once, not repeated when the name has them", () => {
    expect(actionProductLabel({ name: "Kislo mleko 3,2 % m. m.", brand: "Zelene Doline", packSize: "180 g" })).toBe("Kislo mleko 3,2 % m. m., 180 g (Zelene Doline)");
    expect(actionProductLabel({ name: "Sveže mleko SPAR 1 l", brand: "SPAR", packSize: "1 l" })).toBe("Sveže mleko SPAR 1 l");
    expect(actionProductLabel({ name: "Jajca" })).toBe("Jajca");
  });

  it("remove and leaflet, duplicates once, unknown products skipped, nothing → null", () => {
    const lookup = (id: string) => (id === "a" ? { name: "Jajca", brand: "Kmetija" } : undefined);
    expect(actionsDoneText([{ type: "remove", productId: "a" }], lookup)).toBe("Jajca (Kmetija) sem odstranil iz Mojega kataloga.");
    expect(actionsDoneText([{ type: "save", productId: "a" }, { type: "save", productId: "a" }], lookup)).toBe("Jajca (Kmetija) sem dodal v Moj katalog.");
    expect(actionsDoneText([{ type: "open_leaflet", productId: "a" }], lookup)).toBe("Odpiram letak z izdelkom Jajca (Kmetija).");
    expect(actionsDoneText([{ type: "save", productId: "zz" }], lookup)).toBeNull();
    expect(actionsDoneText([], lookup)).toBeNull();
  });
});

// ---------------------------------------------------------------- engine: a scripted model (no network)

function scripted(texts: string[]): ModelClient {
  return {
    messages: {
      stream() {
        const text = texts.shift() ?? "";
        const usage = { input_tokens: 10, output_tokens: 389, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const content = text ? [{ type: "text", text, citations: null }] : [];
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: "end_turn", stop_sequence: null, usage } as unknown as Anthropic.Message;
        let aborted = false;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
          if (text) {
            yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
            for (let i = 0; i < text.length; i += 7) {
              if (aborted) return;
              yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: text.slice(i, i + 7) } } as Anthropic.RawMessageStreamEvent;
            }
            yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          }
          yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 389 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => { aborted = true; } };
        return stream;
      },
    },
  };
}

async function turn(client: ModelClient, text: string) {
  const traces: V2TurnTrace[] = [];
  const logs: string[] = [];
  const engine = createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: (l) => logs.push(l), onTrace: (t) => traces.push(t) });
  const out = { text: "", blocks: [] as MessageBlock[], actions: [] as ChatAction[], done: null as Extract<EngineEvent, { type: "done" }> | null, traces, logs };
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text, history: [], spPlus: true, savedProductIds: [], now: new Date(OCT30) }) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out.text += ev.text;
    else if (ev.type === "block") out.blocks.push(ev.block);
    else if (ev.type === "action") out.actions.push(ev.action);
    else if (ev.type === "done") out.done = ev;
  }
  return out;
}

describe("R6-2 engine: a directives-only answer never leaves the text empty", () => {
  it("colloq t5 shape: ⟦products⟧⟦save⟧ with no prose → the save is confirmed by name, no price, the drop is in the log", async () => {
    const out = await turn(scripted([`⟦products:${KISLO}⟧⟦save:${KISLO}⟧`]), "Dodaj kislo mleko Zelene doline v moj katalog.");
    expect(out.actions).toEqual([{ type: "save", productId: KISLO }]);
    expect(out.text.trim()).not.toBe("");
    expect(out.text).toContain("Kislo mleko 3,2 % m. m.");
    expect(out.text).toContain("sem dodal v Moj katalog.");
    expect(out.text).not.toContain("€");
    expect(out.done?.mode).toBe("live");
    expect(out.blocks.filter((b) => b.type === "products")).toHaveLength(1);
    expect(out.logs.some((l) => /dropped=\d+ \[.*empty answer text \(engine confirmed the action\)/.test(l))).toBe(true);
  });

  it("cards only, no action → the deterministic fallback text; the same card is not shown twice", async () => {
    const out = await turn(scripted([`⟦products:${KISLO}⟧`]), "Imaš kislo mleko Zelene doline?");
    expect(out.text.trim()).not.toBe("");
    expect(out.done?.mode).toBe("fallback");
    expect(out.actions).toEqual([]);
    const offers = out.blocks.flatMap((b) => (b.type === "products" ? b.offerIds : []));
    expect(new Set(offers).size).toBe(offers.length);
    expect(out.logs.some((l) => l.includes("empty answer text (deterministic fallback)"))).toBe(true);
  });

  it("prose with the directives is untouched (no engine confirmation added)", async () => {
    const out = await turn(scripted([`Dodal sem ga v Moj katalog. ⟦products:${KISLO}⟧⟦save:${KISLO}⟧`]), "Dodaj kislo mleko Zelene doline v moj katalog.");
    expect(out.actions).toEqual([{ type: "save", productId: KISLO }]);
    expect(out.text).toContain("Dodal sem ga v Moj katalog.");
    expect(out.text).not.toContain("sem dodal v Moj katalog.");
    expect(out.logs.some((l) => l.includes("empty answer text"))).toBe(false);
  });
});
