/**
 * S5 Change 4 — a diet carried over from an earlier turn ("Pa brez laktoze?" → none) must not empty every later search
 * of the same topic ("Naj bo do 2 evra.", "Pokaži še podobne"): the prefetch drops it, and the answer says that what is
 * shown does NOT meet it. An explicit "potem pa navadno" / "z laktozo" drops it from the state.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { contentWords, dietRelaxedNote, emptyState, interpretFollowUp, rememberQuery, saysNotDiet, stripDietWords } from "@/lib/assistant/v2/state";
import { getOffer } from "@/lib/catalog";

const OCT30 = "2026-10-30T10:00:00+01:00";

function textOnlyClient(text: string): ModelClient {
  return {
    messages: {
      stream() {
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text, citations: null }], stop_reason: "end_turn", stop_sequence: null, usage } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => {} };
        return stream;
      },
    },
  };
}

type Turn = { text: string; offerIds: string[]; mode: string };

function chat(client: (n: number) => ModelClient | null) {
  const store = new InMemorySessionStore();
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let n = 0;
  return async (user: string): Promise<Turn> => {
    const engine = createV2Engine({ client: client(n), sessionStore: store, log: () => {} });
    const out: Turn = { text: "", offerIds: [], mode: "" };
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: `t${n++}`, text: user, history: [...history], spPlus: true, savedProductIds: [], now: new Date(OCT30) }) as AsyncIterable<EngineEvent>) {
      if (ev.type === "text_delta") out.text += ev.text;
      else if (ev.type === "block" && ev.block.type === "products") out.offerIds.push(...ev.block.offerIds);
      else if (ev.type === "done") out.mode = ev.mode;
    }
    history.push({ role: "user", text: user }, { role: "assistant", text: out.text });
    return out;
  };
}

const milkState = () => {
  const s = rememberQuery(emptyState(), "mleko", 0);
  return { ...s, constraints: { ...s.constraints, diet: ["lactose_free" as const] } };
};

describe("diet drop phrases (state)", () => {
  it("'V redu, potem pa navadno. Naj bo do 2 evra.' drops the diet, keeps the topic and sets the budget", () => {
    const fu = interpretFollowUp("V redu, potem pa navadno. Naj bo do 2 evra.", milkState());
    expect(fu.constraints.diet).toEqual([]);
    expect(fu.constraints.budgetCents).toBe(200);
    expect(fu.noNewQuery).toBe(true);
    expect(contentWords("V redu, potem pa navadno. Naj bo do 2 evra.")).toEqual([]);
  });

  it("'lahko tudi z laktozo' and 'ni treba brez laktoze' drop lactose_free", () => {
    for (const q of ["Lahko tudi z laktozo.", "Ni treba brez laktoze.", "ne rabi bit brez laktoze"]) {
      expect(interpretFollowUp(q, milkState()).constraints.diet, q).toEqual([]);
    }
  });

  it("a 'navadno' with no diet held changes nothing; 'brez laktoze' itself still sets the diet", () => {
    const plain = rememberQuery(emptyState(), "mleko", 0);
    expect(interpretFollowUp("potem pa navadno", plain).constraints.diet).toBeUndefined();
    expect(interpretFollowUp("Pa brez laktoze?", plain).constraints.diet).toEqual(["lactose_free"]);
  });

  it("'navadni jogurt' stays a product word; a bare 'navadno' is not one", () => {
    expect(contentWords("3x navadni jogurt 1 kg")).toContain("navadni");
    expect(contentWords("Navadno.")).toEqual([]);
    expect(contentWords("potem pa navadno, do 2 €")).toEqual([]);
  });
});

describe("stripDietWords / 'po čem'", () => {
  it("drops only the given diets' words; keeps the query when nothing else is left", () => {
    expect(stripDietWords("mleko brez laktoze", ["lactose_free"])).toBe("mleko");
    expect(stripDietWords("Bio mleko brez laktoze", ["lactose_free"])).toBe("bio mleko");
    expect(stripDietWords("brez laktoze", ["lactose_free"])).toBe("brez laktoze");
  });

  it("'Kaj podobnega še imate?' / 'daj še kej podobnega' name no product: same topic, not a search for 'imate'", () => {
    expect(contentWords("Kaj podobnega še imate?")).toEqual([]);
    expect(contentWords("daj se kej podobnega")).toEqual([]);
    expect(interpretFollowUp("Kaj podobnega še imate?", milkState()).noNewQuery).toBe(true);
  });

  it("the typo 'bres laktoze' still sets the diet", () => {
    expect(interpretFollowUp("Pa bres laktoze?", rememberQuery(emptyState(), "mleko", 0)).constraints.diet).toEqual(["lactose_free"]);
    expect(contentWords("Pa bres laktoze?")).toEqual([]);
  });

  it("'po čem' / 'pocem' is not a product word", () => {
    expect(contentWords("Po čem je mleko?")).toEqual(["mleko"]);
    expect(contentWords("pocem mleko do 2 jurja")).toEqual(["mleko"]);
  });
});

describe("saysNotDiet / dietRelaxedNote", () => {
  it("accepts an answer that says the products are not lactose-free", () => {
    expect(saysNotDiet("Mleka brez laktoze ni v ponudbi, tu so navadna mleka do 2 €.", ["lactose_free"])).toBe(true);
    expect(saysNotDiet("Ta mleka niso brez laktoze.", ["lactose_free"])).toBe(true);
  });

  it("rejects an answer that does not mention it (or calls them lactose-free)", () => {
    expect(saysNotDiet("Tu so mleka do 2 €.", ["lactose_free"])).toBe(false);
    expect(saysNotDiet("Tu so mleka brez laktoze do 2 €.", ["lactose_free"])).toBe(false);
  });

  it("the engine note itself passes the check", () => {
    expect(saysNotDiet(dietRelaxedNote(["lactose_free"]), ["lactose_free"])).toBe(true);
  });
});

describe("carried diet in the engine (real catalog, no network)", () => {
  it("'Pa brez laktoze?' → none; 'Naj bo do 2 evra.' shows milks up to 2 € and says they are not lactose-free", async () => {
    const say = chat(() => null);
    await say("mleko");
    await say("Pa brez laktoze?");
    const t = await say("Naj bo do 2 evra.");
    expect(t.offerIds.length).toBeGreaterThan(0);
    for (const id of t.offerIds) expect(getOffer(id)?.priceCents ?? 0).toBeLessThanOrEqual(200);
    expect(saysNotDiet(t.text, ["lactose_free"])).toBe(true);
  });

  it("the last query carries the diet words ('mleko brez laktoze'): the relaxed search drops them too", async () => {
    const say = chat(() => null);
    await say("mleko brez laktoze");
    const t = await say("Naj bo do 2 evra.");
    expect(t.offerIds.length).toBeGreaterThan(0);
    for (const id of t.offerIds) expect(getOffer(id)?.priceCents ?? 0).toBeLessThanOrEqual(200);
    expect(saysNotDiet(t.text, ["lactose_free"])).toBe(true);
  });

  it("live: a model answer that does not say so gets the engine note appended", async () => {
    const say = chat((n) => (n === 2 ? textOnlyClient("Tu so mleka do 2 €.") : null));
    await say("mleko");
    await say("Pa brez laktoze?");
    const t = await say("Naj bo do 2 evra.");
    expect(t.mode).toBe("live");
    expect(t.text).toContain(dietRelaxedNote(["lactose_free"]));
  });

  it("live: an answer that already says it gets no note", async () => {
    const say = chat((n) => (n === 2 ? textOnlyClient("Mleka brez laktoze ni, so pa navadna mleka do 2 €.") : null));
    await say("mleko");
    await say("Pa brez laktoze?");
    const t = await say("Naj bo do 2 evra.");
    expect(t.text).not.toContain(dietRelaxedNote(["lactose_free"]));
  });
});
