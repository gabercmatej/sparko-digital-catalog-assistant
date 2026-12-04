/**
 * Round 3 follow-ups end to end through the engine (real local catalog tools, fake model, no network):
 * "pokaži še druge" paging without repeats, "cenejše" with a hard price ceiling, quantity/total questions priced by
 * price_basket, unit prices of earlier products, and priced mentions as context ids.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { autoProductsBlock, pricedMentions, resolveDirective } from "@/lib/assistant/v2/blocks";
import type { EngineEvent, SessionState } from "@/lib/assistant/v2/contracts";
import { consumedOffset, createV2Engine, sameFormFirst } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { basketLines, type ModelClient, type ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { contentWords, currentPackCents, emptyState, interpretFollowUp, packCount, PAGE_SIZE, recordShown, rememberQuery } from "@/lib/assistant/v2/state";
import { getOffer } from "@/lib/catalog";

const NOW = new Date("2026-10-30T10:00:00+01:00");
const SKUTA = "prekmurska-domaca-skuta-1kg-4426";
const BIO_SKUTA = "bio-skuta-kocjancic-500g-4426";
const OKI = "jogurt-oki-doki-zelene-doline-150g-4426";
const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426";
const COLGATE = "colgate-zobna-pasta-75ml-4426";
const HEINEKEN = "heineken-svetlo-pivo-05l-4426";
const TUBORG = "tuborg-svetlo-pivo-6x05l-4426";
const offerOf = (pid: string) => `offer-${pid}`;
const ref = (pid: string) => ({ productId: pid, offerId: offerOf(pid) });

// ---------------------------------------------------------------- fake model: answers each call with the next text

function fakeClient(answers: string[]) {
  const calls: Anthropic.MessageStreamParams[] = [];
  const client: ModelClient = {
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const text = answers.shift() ?? "V redu.";
        const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text, citations: null }], stop_reason: "end_turn", stop_sequence: null, usage } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [], usage: { ...usage, output_tokens: 0 } } } as unknown as Anthropic.RawMessageStreamEvent;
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
  return { client, calls };
}

async function runTurn(store: InMemorySessionStore, text: string, answer: string) {
  const f = fakeClient([answer]);
  const engine = createV2Engine({ client: f.client, sessionStore: store, log: () => {} });
  const events: EngineEvent[] = [];
  for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: true, savedProductIds: [], now: NOW })) events.push(e);
  const context = JSON.stringify(f.calls[0]?.messages ?? []);
  const blocks = events.flatMap((e) => (e.type === "block" && e.block.type === "products" ? [e.block] : []));
  const shownOffers = blocks.flatMap((b) => b.offerIds);
  const done = events.find((e) => e.type === "done") as Extract<EngineEvent, { type: "done" }>;
  const text_ = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
  return { events, context, shownOffers, done, text: text_, state: (await store.get("u", "c")) as SessionState };
}

async function storeWith(s: SessionState): Promise<InMemorySessionStore> {
  const store = new InMemorySessionStore();
  await store.put("u", "c", { ...s, v: 1 }, null);
  return store;
}

// ---------------------------------------------------------------- state reading

describe("follow-up reading (round 3)", () => {
  it("'cenejšega od skute' anchors the named product with its pack price as the ceiling, not paging", () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(HEINEKEN), ref(SKUTA)], 1), "skuta 1 kg", PAGE_SIZE);
    const fu = interpretFollowUp("Ali bo kaj cenejšega od skute?", s);
    expect(fu.kinds).toContain("cheaper");
    expect(fu.more).toBeUndefined();
    expect(fu.cheaper?.anchor.productId).toBe(SKUTA);
    expect(fu.cheaper?.ceilingCents).toBe(currentPackCents(offerOf(SKUTA)));
    expect(interpretFollowUp("pokaži še kaj cenejšega", s).more).toBeUndefined();
  });

  it("content words drop the cheaper / same vocabulary", () => {
    expect(contentWords("Enako, ampak ceneje")).toEqual([]);
    expect(contentWords("in 1 zobno pasto, koliko je skupaj?")).toEqual(["zobno", "pasto"]);
  });

  it("'kero se najbol splača' ranks what is shown: no product words, no new topic (o-mleko-chain colloq t1)", () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(OKI), ref(SKUTA)], 1), "mleko", PAGE_SIZE);
    for (const q of ["kero se najbol splaca", "Ktero se najbolj splača?", "Katero je najugodnejše?"]) {
      expect(contentWords(q)).toEqual([]);
      const fu = interpretFollowUp(q, s);
      expect(fu.noNewQuery).toBe(true);
      expect(fu.newTopic).toBeUndefined();
    }
  });

  it("a budget in words or slang is a budget, not a product ('Do dveh evrov.', 'do 2 jurja')", () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(OKI)], 1), "mleko", PAGE_SIZE);
    for (const [q, cents] of [["Do dveh evrov.", 200], ["do 2 jurja", 200], ["Naj bo do 2 evraa", 200], ["pod pet evrov", 500], ["do 1,50 €", 150]] as const) {
      const fu = interpretFollowUp(q, s);
      expect(fu.constraints.budgetCents, q).toBe(cents);
      expect(fu.noNewQuery, q).toBe(true);
      expect(fu.basket, q).toBeUndefined();
    }
    // a number word without a currency is not a budget
    expect(interpretFollowUp("do dveh", s).constraints.budgetCents).toBeUndefined();
  });

  it("reads pack counts but not prices, weights or percentages", () => {
    expect(packCount("koliko stanejo 4 taksni?")).toBe(4);
    expect(packCount("dodaj dve mleki")).toBe(2);
    expect(packCount("do 5 € in 500 g")).toBeNull();
    expect(packCount("vsaj 30 %")).toBeNull();
    expect(packCount("za stiri osebe")).toBeNull();
    expect(packCount("za 4 ljudi in 2 mleka")).toBe(2);
  });

  it("a meal for 'štiri osebe' is not a basket of four packs; 'rabim 2 mleka' still is", () => {
    const meal = interpretFollowUp("Rabim nekaj za hitro večerjo za štiri osebe do 15 €.", emptyState());
    expect(meal.basket).toBeUndefined();
    expect(meal.kinds).not.toContain("basket");
    const milk = interpretFollowUp("Rabim 2 mleka", emptyState());
    expect(milk.basket?.addQuery).toMatchObject({ packs: 2 });
  });

  it("quantity of the shown product ('4 takšni') is a basket follow-up on that product", () => {
    const fu = interpretFollowUp("koliko stanejo 4 takšni?", recordShown(emptyState(), [ref(OKI)], 1));
    expect(fu.kinds).toContain("basket");
    expect(fu.basket?.referent).toMatchObject({ productId: OKI, packs: 4 });
    expect(fu.action).toBeUndefined();
  });

  it("'in 1 zobno pasto, koliko je skupaj?' adds a searched product to the open list", () => {
    const s: SessionState = { ...emptyState(), basket: { lines: [{ n: 1, productId: PALOMA, packs: 2, status: "to_buy" }] } };
    const fu = interpretFollowUp("in 1 zobno pasto, koliko je skupaj?", s);
    expect(fu.basket).toMatchObject({ includeBasket: true, addQuery: { query: "zobno pasto", packs: 1 } });
  });

  it("the paging offset continues where the last answer stopped", () => {
    expect(consumedOffset(0, ["a", "b", "c", "d", "e", "f"], ["a", "c"])).toBe(3);
    expect(consumedOffset(5, ["a", "b", "c", "d", "e", "f"], [])).toBe(5 + PAGE_SIZE);
    expect(consumedOffset(5, [], ["x"])).toBe(5);
  });
});

// ---------------------------------------------------------------- ledger / blocks

describe("ledger display policy and known offers", () => {
  it("earlier products' prices, including the unit price, are quotable facts", () => {
    const ledger = new TurnLedger("2026-10-30");
    ledger.addKnownOffer(SKUTA, offerOf(SKUTA));
    const o = getOffer(offerOf(SKUTA))!;
    expect(ledger.hasMoney(o.priceCents)).toBe(true);
    expect(ledger.facts.some((f) => f.kind === "price" && f.label === "unit" && f.productId === SKUTA)).toBe(true);
    // a mismatched product/offer pair is ignored
    ledger.addKnownOffer(OKI, offerOf(SKUTA));
    expect(ledger.facts.some((f) => f.kind === "price" && f.productId === OKI)).toBe(false);
  });

  it("hidden products and the price ceiling filter cards (directives and auto blocks), not facts", () => {
    const ledger = new TurnLedger("2026-10-30");
    ledger.addResult({ facts: [], productIds: [SKUTA, BIO_SKUTA], offerIds: [offerOf(SKUTA), offerOf(BIO_SKUTA)] });
    ledger.addKnownOffer(SKUTA, offerOf(SKUTA));
    ledger.addKnownOffer(BIO_SKUTA, offerOf(BIO_SKUTA));
    const ceiling = currentPackCents(offerOf(SKUTA))!;
    ledger.setDisplayPolicy({ excludeProductIds: [SKUTA], maxPackCents: ceiling });
    expect(ledger.displayable(SKUTA, offerOf(SKUTA))).toBe(false);
    expect(ledger.displayable(BIO_SKUTA, offerOf(BIO_SKUTA))).toBe(currentPackCents(offerOf(BIO_SKUTA))! < ceiling);
    const d = resolveDirective(`products:${SKUTA},${BIO_SKUTA}`, ledger);
    expect(d.kind === "block" && d.block.type === "products" ? d.block.offerIds : []).not.toContain(offerOf(SKUTA));
    expect(ledger.hasMoney(getOffer(offerOf(SKUTA))!.priceCents)).toBe(true);
  });

  it("priced mentions list every product whose price the text quotes; cards respect the policy", () => {
    const ledger = new TurnLedger("2026-10-30");
    ledger.addResult({ facts: [], productIds: [SKUTA], offerIds: [offerOf(SKUTA)] });
    ledger.addKnownOffer(SKUTA, offerOf(SKUTA));
    const price = (getOffer(offerOf(SKUTA))!.priceCents / 100).toFixed(2).replace(".", ",");
    const text = `Prekmurska domača skuta stane ${price} €.`;
    expect(pricedMentions(text, ledger, { displayableOnly: false }).map((m) => m.productId)).toEqual([SKUTA]);
    ledger.setDisplayPolicy({ excludeProductIds: [SKUTA] });
    expect(pricedMentions(text, ledger, { displayableOnly: true })).toEqual([]);
    expect(autoProductsBlock(text, ledger)).toBeNull();
  });

  it("basketLines reads price_basket lines", () => {
    expect(basketLines({ lines: [{ product_id: OKI, offer_id: offerOf(OKI), packs: 4 }, { product_id: 3 }] })).toEqual([{ productId: OKI, packs: 4 }]);
    expect(basketLines(null)).toEqual([]);
  });
});

// ---------------------------------------------------------------- engine

describe("engine follow-ups (fake model, local catalog)", () => {
  it("'pokaži še druge' never shows a product of the previous answer, even if the model asks for it", async () => {
    const shown = [ref(HEINEKEN), ref(TUBORG)];
    const store = await storeWith(rememberQuery(recordShown(emptyState(), shown, 1), "pivo", 0));
    const r = await runTurn(store, "Pokaži še druge", `Tu je še nekaj piv. ⟦products:${HEINEKEN}⟧`);
    expect(r.events.find((e) => e.type === "tool")).toMatchObject({ name: "search_products" });
    expect(r.shownOffers).not.toContain(offerOf(HEINEKEN));
    expect(r.shownOffers).not.toContain(offerOf(TUBORG));
    expect(r.shownOffers.length).toBeGreaterThan(0);
    // the next "še" continues after this page
    expect(r.state.referents.lastOffset).toBeGreaterThan(0);
  });

  it("'cenejše od skute' shows only products below the skuta's price and gives the model the cheaper pack", async () => {
    const store = await storeWith(rememberQuery(recordShown(emptyState(), [ref(SKUTA)], 1), "skuta 1 kg", 1));
    const r = await runTurn(store, "Ali bo kaj cenejšega od skute?", `Cenejša je bio skuta. ⟦products:${SKUTA},${BIO_SKUTA}⟧`);
    expect(r.context).toContain(BIO_SKUTA);
    expect(r.shownOffers).toEqual([offerOf(BIO_SKUTA)]);
    const ceiling = currentPackCents(offerOf(SKUTA))!;
    for (const o of r.shownOffers) expect(getOffer(o)!.priceCents).toBeLessThan(ceiling);
  });

  it("'koliko stanejo 4 takšni?' prices the shown product with price_basket and shows it", async () => {
    const store = await storeWith(rememberQuery(recordShown(emptyState(), [ref(OKI)], 1), "jogurt oki doki", 1));
    const total = ((getOffer(offerOf(OKI))!.priceCents * 4) / 100).toFixed(2).replace(".", ",");
    const r = await runTurn(store, "koliko stanejo 4 takšni?", `Štirje jogurti stanejo skupaj ${total} €.`);
    expect(r.events.find((e) => e.type === "tool")).toMatchObject({ name: "price_basket", ok: true });
    expect(r.text).toContain(total);
    expect(r.shownOffers).toContain(offerOf(OKI));
    expect(r.done.contextProductIds).toContain(OKI);
    expect(r.state.basket?.lines).toEqual([{ n: 1, productId: OKI, packs: 4, status: "to_buy" }]);
  });

  it("'dodaj 2 toaletna papirja' then 'in 1 zobno pasto, koliko je skupaj?' keeps the list and totals both", async () => {
    const store = new InMemorySessionStore();
    const first = await runTurn(store, "dodaj 2 toaletna papirja", "Dodal sem toaletni papir.");
    expect(first.events.find((e) => e.type === "tool")).toMatchObject({ name: "price_basket", ok: true });
    expect(first.state.basket?.lines.map((l) => [l.productId, l.packs])).toEqual([[PALOMA, 2]]);
    expect(first.shownOffers).toContain(offerOf(PALOMA));

    const sum = ((getOffer(offerOf(PALOMA))!.priceCents * 2 + getOffer(offerOf(COLGATE))!.priceCents) / 100).toFixed(2).replace(".", ",");
    const second = await runTurn(store, "in 1 zobno pasto, koliko je skupaj?", `Skupaj boste plačali ${sum} €.`);

    expect(second.text).toContain(sum);
    expect(second.shownOffers).toContain(offerOf(COLGATE));
    expect(second.state.basket?.lines.map((l) => [l.productId, l.packs])).toEqual([[PALOMA, 2], [COLGATE, 1]]);
  });

  it("an earlier product's price quoted again counts as a context product", async () => {
    const store = await storeWith(rememberQuery(recordShown(emptyState(), [ref(SKUTA)], 1), "skuta 1 kg", 1));
    const price = (getOffer(offerOf(SKUTA))!.priceCents / 100).toFixed(2).replace(".", ",");
    const r = await runTurn(store, "hvala", `Prekmurska domača skuta stane ${price} €.`);
    expect(r.text).toContain(price);
    expect(r.done.contextProductIds).toContain(SKUTA);
  });
});

// ---------------------------------------------------------------- deterministic cards the live answer must keep

describe("required cards from the turn's deterministic lookup (V4)", () => {
  const SEGAFREDO = "segafredo-kava-v-zrnu-1kg-4426";
  const BIG_JOGURT = ["navadni-jogurt-mu-pet-1kg-4426", "sadni-jogurt-mu-tekoci-pet-1kg-4426", "jogurt-mu-athentikos-vedro-1kg-4426"];

  it("'večje pakiranje': a live answer without cards still gets the larger packs, never the small one", async () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(OKI)], 1), "jogurt", PAGE_SIZE);
    const store = await storeWith({ ...s, referents: { ...s.referents, focusProductId: OKI } });
    const r = await runTurn(store, "Ne, mislil sem večje pakiranje", "Tu so večja pakiranja jogurta.");
    expect(r.done.mode).toBe("live");
    expect(r.shownOffers.some((o) => BIG_JOGURT.map(offerOf).includes(o))).toBe(true);
    expect(r.shownOffers).not.toContain(offerOf(OKI));
    expect(r.context).toContain("Večja pakiranja so že najdena");
  });

  it("'a je kaj cenejšega': cheaper products found by the lookup get cards even when the model shows none", async () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(SEGAFREDO)], 1), "segafredo kava v zrnu", PAGE_SIZE);
    const store = await storeWith({ ...s, referents: { ...s.referents, focusProductId: SEGAFREDO } });
    const r = await runTurn(store, "a je kaj cenejsega", "Poglej te možnosti.");
    expect(r.done.mode).toBe("live");
    expect(r.shownOffers.length).toBeGreaterThan(0);
    expect(r.shownOffers).not.toContain(offerOf(SEGAFREDO));
    const ceiling = currentPackCents(offerOf(SEGAFREDO))!;
    for (const o of r.shownOffers) expect(currentPackCents(o)!).toBeLessThan(ceiling);
    expect(r.context).toContain("Cenejše možnosti so že najdene");
  });

  it("sameFormFirst puts rows of another form (volume vs weight) last and keeps the rest in order", () => {
    const STARBUCKS = "kava-starbucks-220ml-4426";
    const ids = [STARBUCKS, "unknown-product-x", SEGAFREDO];
    const r = { ok: true, data: { results: ids.map((id) => ({ product_id: id, offer: { offer_id: offerOf(id) } })) }, productIds: ids, offerIds: ids.map(offerOf), facts: [] } as unknown as Parameters<typeof sameFormFirst>[0];
    const out = sameFormFirst(r, SEGAFREDO);
    if (!out.ok) throw new Error("expected an ok result");
    expect(out.productIds).toEqual(["unknown-product-x", SEGAFREDO, STARBUCKS]);
    expect(out.offerIds).toEqual(["unknown-product-x", SEGAFREDO, STARBUCKS].map(offerOf));
    expect((out.data as { results: { product_id: string }[] }).results.map((x) => x.product_id)).toEqual(["unknown-product-x", SEGAFREDO, STARBUCKS]);
  });

  it("'a je kaj cenejšega' for coffee beans lists same-form coffee before a coffee drink", async () => {
    const STARBUCKS = "kava-starbucks-220ml-4426";
    const s = rememberQuery(recordShown(emptyState(), [ref(SEGAFREDO)], 1), "segafredo kava v zrnu", PAGE_SIZE);
    const store = await storeWith({ ...s, referents: { ...s.referents, focusProductId: SEGAFREDO } });
    const r = await runTurn(store, "a je kaj cenejsega", "Poglej te možnosti.");
    expect(r.shownOffers.length).toBeGreaterThan(1);
    expect(r.shownOffers[0]).not.toBe(offerOf(STARBUCKS));
    const at = r.shownOffers.indexOf(offerOf(STARBUCKS));
    if (at >= 0) expect(at).toBe(r.shownOffers.length - 1);
  });

  it("a comparison shows every compared product even when the answer shows only the recommended one", async () => {
    const PERWOLL = "perwoll-detergent-gel-3l-4426";
    const WEISSER = "weisser-riese-pranje-perila-gel-225l-4426";
    const r = await runTurn(new InMemorySessionStore(), "Perwoll ali Weisser Riese, kaj je ceneje?", `Ceneje je Weisser Riese. ⟦products:${WEISSER}⟧`);
    expect(r.events.find((e) => e.type === "tool")).toMatchObject({ name: "compare_products" });
    expect(r.shownOffers).toContain(offerOf(WEISSER));
    expect(r.shownOffers).toContain(offerOf(PERWOLL));
  });

  it("an empty live answer degrades to the composed answer of the lookup", async () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(OKI)], 1), "jogurt", PAGE_SIZE);
    const store = await storeWith({ ...s, referents: { ...s.referents, focusProductId: OKI } });
    const r = await runTurn(store, "Ne, mislil sem večje pakiranje", "");
    expect(r.done.mode).toBe("fallback");
    expect(r.text).toMatch(/pakiranja za »/);
    expect(r.shownOffers.some((o) => BIG_JOGURT.map(offerOf).includes(o))).toBe(true);
  });
});
