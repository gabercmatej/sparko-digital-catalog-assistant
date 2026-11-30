import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent, EngineUsage } from "@/lib/assistant/v2/contracts";
import { createV2Engine, remapToToday } from "@/lib/assistant/v2/engine";
import { packCentsOf, todayOffer, TurnLedger } from "@/lib/assistant/v2/ledger";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { applySessionUpdate, createUpdateSessionTool, type UpdateSessionInput } from "@/lib/assistant/v2/sessionTool";
import type { SessionState } from "@/lib/assistant/v2/contracts";
import { emptyState, recordShown } from "@/lib/assistant/v2/state";
import { validateSentence } from "@/lib/assistant/v2/validator";

// Round 5 integrity items. Offline: catalog fixtures only, no network, no model (or a fake one).

const OCT30 = "2026-10-30";
const NOV05 = "2026-11-05";
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
const MILK_OFFER = `offer-${MILK}`; // 1,19 € (regular 1,55 €)
const YOG = "navadni-jogurt-mu-pet-1kg-4426";
const YOG_OFFER = `offer-${YOG}`; // 1,49 €
// Expired on 27 Oct; from 28 Oct the same item is offered under a different product id (catalog 1526), 2,99 € instead of 3,99 €.
const PAINT_OLD = "barve-za-obraz-4326";
const PAINT_OLD_OFFER = `offer-${PAINT_OLD}`;
const PAINT_NEW = "barve-za-obraz-1526";
const PAINT_NEW_OFFER = `offer-${PAINT_NEW}`;

const reasons = (s: string, l: TurnLedger) => validateSentence(s, l).map((v) => v.reason);

function nulls(over: Partial<UpdateSessionInput>): UpdateSessionInput {
  return {
    goal_kind: null,
    goal_summary: null,
    budget_eur: null,
    servings: null,
    diet: null,
    exclude_terms: null,
    exclude_product_ids: null,
    prefer_larger_pack: null,
    banner: null,
    focus_ordinal: null,
    focus_product_id: null,
    summary: null,
    clear: null,
    ...over,
  };
}

describe("round 5 / 1: user numbers are not facts (no ledger seeding from history)", () => {
  it("a price the user typed cannot be repeated as a product price", () => {
    const l = new TurnLedger(OCT30);
    l.addUserText("Mleko je včeraj stalo 3,49 €, kajne?");
    expect(l.hasMoney(349)).toBe(false);
    expect(reasons("Mleko stane 3,49 €.", l)).toEqual(["znesek ni v rezultatih orodij"]);
  });

  it("a percent the user typed is not a fact; a budget and a head count are", () => {
    const l = new TurnLedger(OCT30);
    l.addUserText("Iščem 30 % popust, kosilo za 4 osebe do 10 €.");
    expect(l.hasPercent(30)).toBe(false);
    expect(reasons("Popust je 30 %.", l)).toEqual(["odstotek ni v rezultatih orodij"]);
    expect(l.isTotal(1000)).toBe(true);
    expect(reasons("Tvoj proračun je 10,00 €.", l)).toEqual([]);
    expect(l.hasCount(4)).toBe(true);
  });
});

describe("round 5 / 2: an expired earlier offer re-resolves to today's offer, else no price and no card", () => {
  it("mleko 4426 on 5 Nov: no current offer -> no pair, no price, not displayable", () => {
    expect(todayOffer(MILK, NOV05)).toBeNull();
    const l = new TurnLedger(NOV05);
    expect(l.addKnownOffer(MILK, MILK_OFFER)).toBeNull();
    expect(l.hasMoney(119)).toBe(false);
    expect(l.displayable(MILK, MILK_OFFER)).toBe(false);
    expect(reasons("Mleko stane 1,19 €.", l)).toEqual(["znesek ni v rezultatih orodij"]);
  });

  it("the same offer is a fact while it is valid", () => {
    const l = new TurnLedger(OCT30);
    expect(l.addKnownOffer(MILK, MILK_OFFER)).toEqual({ productId: MILK, offerId: MILK_OFFER });
    expect(l.hasMoney(119)).toBe(true);
    expect(l.displayable(MILK, MILK_OFFER)).toBe(true);
  });

  it("barve za obraz: the 43/26 offer re-resolves to the 15/26 one (new id, new price)", () => {
    const day = "2026-10-28";
    expect(todayOffer(PAINT_OLD, day)).toEqual({ productId: PAINT_NEW, offerId: PAINT_NEW_OFFER });
    const l = new TurnLedger(day);
    expect(l.addKnownOffer(PAINT_OLD, PAINT_OLD_OFFER)).toEqual({ productId: PAINT_NEW, offerId: PAINT_NEW_OFFER });
    expect(l.isPriceOf(PAINT_NEW, 299)).toBe(true);
    expect(l.isPriceOf(PAINT_NEW, 399)).toBe(false);
    expect(l.displayable(PAINT_OLD, PAINT_OLD_OFFER)).toBe(false);
    expect(l.displayable(PAINT_NEW, PAINT_NEW_OFFER)).toBe(true);
  });

  it("remapToToday moves expired shown referents (and the focus) to today's offer, keeps those with none", () => {
    let s: SessionState = recordShown(emptyState(), [{ productId: PAINT_OLD, offerId: PAINT_OLD_OFFER }, { productId: MILK, offerId: MILK_OFFER }], 1);
    s = { ...s, referents: { ...s.referents, focusProductId: PAINT_OLD } };
    const r = remapToToday(s, "2026-10-28");
    expect(r.referents.shown.map((x) => x.offerId)).toEqual([PAINT_NEW_OFFER, MILK_OFFER]);
    expect(r.referents.focusProductId).toBe(PAINT_NEW);
    // 5 Nov: neither has a current offer -> unchanged (the ledger then has no price for them).
    const unchanged = recordShown(emptyState(), [{ productId: MILK, offerId: MILK_OFFER }], 1);
    expect(remapToToday(unchanged, NOV05)).toBe(unchanged);
  });
});

describe("round 5 / 3: a price binds only to its own product", () => {
  const l = new TurnLedger(OCT30);
  l.addKnownOffer(MILK, MILK_OFFER);
  l.addKnownOffer(YOG, YOG_OFFER);

  it("swapped prices are violations", () => {
    expect(reasons("Sveže mleko stane 1,49 €.", l)).toEqual(["cena ne pripada izdelku"]);
    expect(reasons("Navadni jogurt Mu stane 1,19 €.", l)).toEqual(["cena ne pripada izdelku"]);
    expect(reasons("Sveže mleko stane 1,19 €, navadni jogurt Mu pa 1,19 €.", l)).toEqual(["cena ne pripada izdelku"]);
  });

  it("correct pairs pass", () => {
    expect(reasons("Sveže mleko stane 1,19 €.", l)).toEqual([]);
    expect(reasons("Navadni jogurt Mu stane 1,49 €.", l)).toEqual([]);
    expect(reasons("Sveže mleko stane 1,19 €, navadni jogurt Mu pa 1,49 €.", l)).toEqual([]);
  });
});

describe("round 5 / 4: the »cenejše« ceiling also binds the text", () => {
  it("a not-cheaper product's price in the text is a violation; the reference price is exempt", () => {
    const l = new TurnLedger(OCT30);
    l.addKnownOffer(MILK, MILK_OFFER);
    l.addKnownOffer(YOG, YOG_OFFER);
    l.setDisplayPolicy({ excludeProductIds: [MILK], maxPackCents: 119 });
    expect(l.ceilingCents()).toBe(119);
    expect(reasons("Navadni jogurt Mu stane 1,49 €.", l)).toEqual(["izdelek ni cenejši"]);
    expect(l.displayable(YOG, YOG_OFFER)).toBe(false);
    expect(reasons("Sveže mleko stane 1,19 €.", l)).toEqual([]);
  });

  it("the engine takes the ceiling from today's offer of the anchor: no card at or above it", async () => {
    const say = chat(`${OCT30}T10:00:00+01:00`);
    await say("sveže mleko SPAR");
    const t = await say("Enako, ampak ceneje");
    expect(t.offerIds).not.toContain(MILK_OFFER);
    for (const o of t.offerIds) expect(packCentsOf(o) ?? Infinity).toBeLessThan(119);
  });
});

describe("round 5 / 5: an unknown pack price is not »cheaper«", () => {
  it("unknown offer -> no pack price, not displayable under a ceiling", () => {
    expect(packCentsOf("offer-ki-ne-obstaja")).toBeNull();
    const l = new TurnLedger(OCT30);
    l.setDisplayPolicy({ maxPackCents: 10_000 });
    expect(l.displayable("ni-v-katalogu", "offer-ki-ne-obstaja")).toBe(false);
    expect(l.cheaperThanCeiling("ni-v-katalogu")).toBe(false);
    expect(l.displayable(YOG, YOG_OFFER)).toBe(true); // a known, lower pack price passes
  });
});

describe("round 5 / 6: malformed and bare money", () => {
  const l = new TurnLedger(OCT30);
  l.addKnownOffer(MILK, MILK_OFFER);

  it("'1,999 €' and a bare 'stane 3,49' are caught", () => {
    expect(validateSentence("Mleko stane 1,999 €.", l).length).toBeGreaterThan(0);
    expect(validateSentence("Mleko stane 3,49.", l).length).toBeGreaterThan(0);
    expect(validateSentence("Mleko stane 1,19.", l)).toEqual([]); // bare but backed
    expect(validateSentence("Mleko stane 1,19 €.", l)).toEqual([]);
  });
});

describe("round 5 / 7: prefetch tool calls are counted", () => {
  it("usage.toolCalls includes the deterministic lookup before the model", async () => {
    const t = await chat(`${OCT30}T10:00:00+01:00`, textOnlyClient("Tukaj je mleko."))("sveže mleko SPAR");
    expect(t.mode).toBe("live");
    expect(t.tools.length).toBeGreaterThan(0);
    expect(t.usage?.toolCalls ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("prefetch calls count toward the per-turn cap: a model that keeps calling tools stays within it", async () => {
    for (const maxToolCalls of [1, 3]) {
      const engine = createV2Engine({ client: toolLoopClient(), sessionStore: new InMemorySessionStore(), log: () => {}, budget: { maxToolCalls } });
      let usage: EngineUsage | undefined;
      for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text: "sveže mleko SPAR", history: [], spPlus: true, savedProductIds: [], now: new Date(`${OCT30}T10:00:00+01:00`) }) as AsyncIterable<EngineEvent>) {
        if (ev.type === "done") usage = ev.usage;
      }
      expect(usage).toBeDefined();
      expect(usage!.toolCalls).toBeGreaterThanOrEqual(1);
      expect(usage!.toolCalls).toBeLessThanOrEqual(maxToolCalls);
    }
  });
});

describe("round 5 / 8: focus_product_id only for shown / this turn's products", () => {
  it("applySessionUpdate rejects a real but unseen product with invalid_input", () => {
    const r = applySessionUpdate(emptyState(), nulls({ focus_product_id: YOG }), () => false);
    expect(r.code).toBe("invalid_input");
    expect(r.state.referents.focusProductId).toBeUndefined();
    const ok = applySessionUpdate(emptyState(), nulls({ focus_product_id: YOG }), (id) => id === YOG);
    expect(ok.code).toBeUndefined();
    expect(ok.state.referents.focusProductId).toBe(YOG);
    expect(applySessionUpdate(emptyState(), nulls({ focus_product_id: "izmisljen" }), () => true).code).toBe("not_found");
  });

  it("the tool returns ok:false / invalid_input and leaves the session unchanged", async () => {
    let s = emptyState();
    const tool = createUpdateSessionTool({ get: () => s, set: (n) => (s = n) }, () => false);
    const r = await tool.run(nulls({ focus_product_id: YOG }), { asOf: OCT30 } as Parameters<typeof tool.run>[1]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("invalid_input");
    expect(s.referents.focusProductId).toBeUndefined();
  });
});

// ---------------------------------------------------------------- helpers

type Turn = { text: string; offerIds: string[]; tools: string[]; mode: string; usage?: EngineUsage };

function chat(now: string, client: ModelClient | null = null) {
  const engine = createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: () => {} });
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let n = 0;
  return async (user: string): Promise<Turn> => {
    const out: Turn = { text: "", offerIds: [], tools: [], mode: "" };
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: `t${n++}`, text: user, history: [...history], spPlus: true, savedProductIds: [], now: new Date(now) }) as AsyncIterable<EngineEvent>) {
      if (ev.type === "text_delta") out.text += ev.text;
      else if (ev.type === "block" && ev.block.type === "products") out.offerIds.push(...ev.block.offerIds);
      else if (ev.type === "tool") out.tools.push(ev.name);
      else if (ev.type === "done") {
        out.mode = ev.mode;
        out.usage = ev.usage;
      }
    }
    history.push({ role: "user", text: user }, { role: "assistant", text: out.text });
    return out;
  };
}

/** A model that answers every request with another search_products call. */
function toolLoopClient(): ModelClient {
  let n = 0;
  return {
    messages: {
      stream() {
        const id = `tu${n++}`;
        const input = { query: "jogurt" };
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "tool_use", id, name: "search_products", input }], stop_reason: "tool_use", stop_sequence: null, usage } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: "search_products", input: {} } } as unknown as Anthropic.RawMessageStreamEvent;
          yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          yield { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => {} };
        return stream;
      },
    },
  };
}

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
