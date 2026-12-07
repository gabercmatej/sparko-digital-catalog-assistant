import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { repairRanges, validateText } from "@/lib/assistant/v2/validator";
import { StreamGate } from "@/lib/assistant/v2/stream";
import { getTool } from "@/lib/assistant/v2/tools";
import { brandFollowUp, chatQuery, contentWords, emptyState, fold, rememberQuery } from "@/lib/assistant/v2/state";
import { basketTotalNote, compareParts, comparePricesNote, createV2Engine, restrictionNote, withSessionCap } from "@/lib/assistant/v2/engine";
import { dropRepeatedOpening, type ModelClient } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { UNRESOLVED_REFERENT_NONE_SHOWN_TEXT } from "@/lib/assistant/v2/fallback";
import type { EngineEvent, SessionState } from "@/lib/assistant/v2/contracts";
import type { ToolDefinition } from "@/lib/assistant/v2/contracts";
import { categoryAsk, categoryTypo, deniesCategory } from "@/lib/assistant/v2/categoryTypo";
import { brandIndex } from "@/lib/assistant/v2/brandTypo";
import { products as catalogProducts } from "@/lib/catalog";

const ASOF = "2026-12-04";
const MOLLY_XXL = "molly-priboljsek-za-macke-xxl-150g-4426"; // 1,19 €
const MOLLY_LOSOS = "molly-poslastica-za-macke-piscanec-sir-losos-70g-4426"; // 0,55 € (redno 0,69 €)
const MOLLY_TRAVA = "molly-poslastica-za-macke-s-macjo-travo-70g-4426"; // 0,59 € (redno 0,79 €)
const WHISKAS_BRIKETI = "whiskas-briketi-za-macke-14kg-4426"; // 5,49 €
const WHISKAS_MOKRA = "whiskas-macja-mokra-hrana-4x85g-4426"; // 4,96 €

async function compared(ids: string[]): Promise<TurnLedger> {
  const t = getTool("compare_products")!;
  const parsed = t.parse({ product_ids: ids });
  if (!parsed.ok) throw new Error("parse");
  const r = await t.run(parsed.value, { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] } as never);
  if (!r.ok) throw new Error("compare_products failed");
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return l;
}
const flagged = (text: string, l: TurnLedger) => validateText(text, l).map((v) => `${v.raw} ${v.reason}`);
const cats = () => compared([WHISKAS_BRIKETI, WHISKAS_MOKRA, MOLLY_XXL, MOLLY_LOSOS, MOLLY_TRAVA]);
const run = (l: TurnLedger, text: string) => {
  const g = new StreamGate(l, { drop: true });
  for (let i = 0; i < text.length; i += 7) g.push(text.slice(i, i + 7));
  g.end();
  return g;
};

describe("R7-5a price ranges: X = lowest, Y = highest of the named products", () => {
  it("a-macke: »poslastice Molly med 0,59 € in 1,19 €« is wrong and is repaired to the poslastice's true range", async () => {
    const l = await cats();
    const s = "Ostale poslastice Molly so med 0,59 € in 1,19 €.";
    expect(flagged(s, l).some((f) => f.includes("razpon cen"))).toBe(true);
    expect(repairRanges(s, l)).toBe("Ostale poslastice Molly so med 0,55 € in 0,59 €.");
    const g = run(l, `Whiskas briketi stanejo 5,49 €. ${s} Želiš še kaj?`);
    expect(g.released).toContain("med 0,55 € in 0,59 €");
    expect(g.released).not.toContain("1,19");
    expect(g.violations).toHaveLength(0);
  });

  it("the whole brand: »Molly izdelki od 0,59 € do 1,19 €« → od 0,55 € do 1,19 €", async () => {
    const l = await cats();
    expect(repairRanges("Izdelki Molly stanejo od 0,59 € do 1,19 €.", l)).toBe("Izdelki Molly stanejo od 0,55 € do 1,19 €.");
  });

  it("a correct range passes untouched", async () => {
    const l = await cats();
    for (const s of ["Poslastice Molly so med 0,55 € in 0,59 €.", "Izdelki Molly stanejo od 0,55 € do 1,19 €.", "Whiskas: 4,96–5,49 €."]) {
      expect(flagged(s, l), s).toEqual([]);
      expect(repairRanges(s, l), s).toBe(s);
    }
  });

  it("a range over a subset (Whiskas only, Molly also in the ledger) is checked against the subset", async () => {
    const l = await cats();
    expect(flagged("Izdelki Whiskas so med 4,96 € in 5,49 €.", l)).toEqual([]);
    expect(repairRanges("Izdelki Whiskas so med 0,55 € in 5,49 €.", l)).toBe("Izdelki Whiskas so med 4,96 € in 5,49 €.");
  });

  it("EUR formatting: »0,59 EUR«, »€ 0,59«, »0,59–1,19 €« keep their form", async () => {
    const l = await cats();
    expect(repairRanges("Poslastice Molly so med 0,59 EUR in 1,19 EUR.", l)).toBe("Poslastice Molly so med 0,55 EUR in 0,59 EUR.");
    expect(repairRanges("Poslastice Molly so med € 0,59 in € 1,19.", l)).toBe("Poslastice Molly so med € 0,55 in € 0,59.");
    expect(repairRanges("Poslastice Molly: 0,59–1,19 €.", l)).toBe("Poslastice Molly: 0,55–0,59 €.");
  });

  it("regular prices: »redne cene med 0,69 € in 0,79 €« is the regular range; »sicer« too", async () => {
    const l = await cats();
    expect(flagged("Redne cene poslastic Molly so med 0,69 € in 0,79 €.", l)).toEqual([]);
  });

  it("dates, unit prices and savings are not price ranges", async () => {
    const l = await cats();
    for (const s of [
      "Katalog velja od 28. 10. do 3. 11. 2026.",
      "Poslastice Molly stanejo od 7,86 do 8,43 €/kg.",
      "Pri poslasticah Molly prihraniš med 0,14 € in 0,20 €.",
    ])
      expect(repairRanges(s, l), s).toBe(s);
  });

  it("a range that cannot be repaired is dropped", async () => {
    const l = await compared([MOLLY_LOSOS, WHISKAS_BRIKETI]);
    // One product of the brand: no lowest–highest to set; the claim is not verified either.
    const g = run(l, "Poslastice Molly so med 0,10 € in 0,20 €. Želiš še kaj?");
    expect(g.released.trim()).toBe("Želiš še kaj?");
  });
});

describe("R7-5e colloquial chat verbs are never product words", () => {
  it("chatQuery drops (i)mate / maš / mam / rabim / kolko / »a je«, keeps the product words", () => {
    expect(chatQuery("lindt cokolada mate")).toBe("lindt cokolada");
    expect(chatQuery("a maš Milka čokolado")).toBe("Milka čokolado");
    expect(chatQuery("a je Milka v akciji")).toBe("Milka v akciji");
    expect(chatQuery("mam rabim mleko")).toBe("mleko");
    expect(chatQuery("Kolko")).toBe("Kolko"); // nothing else: unchanged (the caller asks instead)
    expect(chatQuery("jogurt brez laktoze do 2 €")).toBe("jogurt brez laktoze do 2 €");
    expect(chatQuery("cenejše od Milka čokolade")).toBe("cenejše od Milka čokolade");
  });

  it("»Pa Milka?« after »lindt cokolada mate« carries »cokolada«, not »mate«", () => {
    const f = brandFollowUp("lindt cokolada mate", "Pa Milka?", emptyState());
    expect(f?.kind).toEqual(["cokolada"]);
    expect(f?.kindLabel).toBe("cokolada");
  });

  it("the carried query and the model's own search query lose the chat verb", async () => {
    expect(rememberQuery(emptyState(), "lindt cokolada mate").referents.lastQuery).toBe("lindt cokolada");
    const inputs: unknown[] = [];
    const tool = { name: "search_products", run: async (v: unknown) => (inputs.push(v), { ok: true }) } as unknown as ToolDefinition;
    await withSessionCap(tool, () => undefined).run({ query: "milka cokolada mate" }, {} as never);
    expect(inputs).toEqual([{ query: "milka cokolada" }]);
  });

  it("contentWords sees no product word in »mate« / »maš« / »kolko«", () => {
    expect(contentWords("lindt cokolada mate")).toEqual(["lindt", "cokolada"]);
    expect(contentWords("Kolko stane tisto?")).toEqual([]);
  });
});

describe("R7-5d »A ali/al B, kaj je ceneje« query", () => {
  it("drops the link and the comparatives, keeps both products", () => {
    expect(chatQuery("Paloma al Violeta cenejši")).toBe("Paloma Violeta");
    expect(chatQuery("bolj poceni Paloma ali Violeta")).toBe("Paloma Violeta");
    expect(chatQuery("Paloma oz. Violeta")).toBe("Paloma Violeta");
  });
});

describe("R7-5f one clarification opening, ending with the question", () => {
  it("a repair's opening that repeats the released one is dropped", () => {
    expect(
      dropRepeatedOpening("Ne vidim, na kateri izdelek misliš.\n\n", "Ne vem še, na kateri izdelek misliš. Napiši mi ime ali vrsto izdelka, na primer »mleko«."),
    ).toBe("Napiši mi ime ali vrsto izdelka, na primer »mleko«.");
    // Not a repeat: kept as is.
    expect(dropRepeatedOpening("Mleko stane 1,19 €. ", "Jajca stanejo 4,99 €. Skupaj 6,18 €.")).toBe("Jajca stanejo 4,99 €. Skupaj 6,18 €.");
    expect(dropRepeatedOpening("", "Ne vem, na kateri izdelek misliš.")).toBe("Ne vem, na kateri izdelek misliš.");
  });

  it("»Po čem je to?« / »Kolko stane tisto?« with nothing shown: one question, no lookup, no model call", async () => {
    const client = { messages: { stream: () => { throw new Error("the model must not be called"); } } } as unknown as ModelClient;
    for (const text of ["Po čem je to?", "Kolko stane tisto?", "Koliko stane tisto?"]) {
      const engine = createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: () => {} });
      const events: EngineEvent[] = [];
      for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: false, savedProductIds: [], now: new Date("2026-12-04T10:00:00Z") })) events.push(e);
      const answer = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
      expect(answer, text).toBe(UNRESOLVED_REFERENT_NONE_SHOWN_TEXT);
      expect(answer.trim().endsWith("?")).toBe(true);
      expect((answer.match(/misliš|v mislih/g) ?? []).length).toBeLessThanOrEqual(2);
      expect(events.some((e) => e.type === "tool" || e.type === "block")).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: "done", mode: "live" });
    }
  });
});

const textClient = (text: string): ModelClient => ({
  messages: {
    stream() {
      const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text, citations: null }], stop_reason: "end_turn", stop_sequence: null, usage };
      async function* events() {
        yield { type: "message_start", message: { ...message, content: [], usage: { ...usage, output_tokens: 0 } } };
        yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } };
        yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
        yield { type: "content_block_stop", index: 0 };
        yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } };
      }
      return { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => {} };
    },
  },
}) as unknown as ModelClient;

describe("R7-5g »koliko bo skupaj« on an open list states the list's new total", () => {
  const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 €
  const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 €
  const JAJCA = "jajca-izpod-kamniskih-planin-jata-emona-18-4426"; // 4,99 €
  const listState = (milk: string): SessionState => {
    const base = emptyState();
    const shown = [JAJCA, SVEZE, TRAJNO].map((productId, i) => ({ productId, offerId: `offer-${productId}`, ordinal: i + 1, turn: 1 }));
    return {
      ...base,
      referents: { ...base.referents, shown },
      basket: {
        lines: [
          { n: 1, productId: milk, packs: 1, status: "to_buy", item: "mleko" },
          { n: 2, productId: JAJCA, packs: 1, status: "to_buy", item: "jajca" },
        ],
      },
    };
  };
  const turn = async (state: SessionState, answer: string) => {
    const store = new InMemorySessionStore();
    await store.put("u", "c", { ...state, v: 1 }, null);
    const engine = createV2Engine({ client: textClient(answer), sessionStore: store, log: () => {} });
    const events: EngineEvent[] = [];
    const text = "Koliko bo skupaj, če vzamem eno sveže mleko?";
    for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: true, savedProductIds: [], now: new Date("2026-12-04T10:00:00Z") })) events.push(e);
    return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
  };

  it("the model priced only the milk: the engine adds milk 1,19 € + eggs 4,99 € = 6,18 €", async () => {
    const out = await turn(listState(SVEZE), "Eno sveže mleko 3,5 % m. m. (1 l) stane 1,19 €.");
    expect(out).toContain("1,19 €");
    expect(out).toMatch(/Skupaj za ves seznam \(po cenah iz arhivskega kataloga\): .*1,19 €(?: \(s SPAR plus kartico\))? \+ .*4,99 €(?: \(s SPAR plus kartico\))? = 6,18 €\./);
  });

  it("the milk line was trajno: the sveže milk replaces it (6,18 €, not 7,17 €)", async () => {
    const out = await turn(listState(TRAJNO), "Eno sveže mleko stane 1,19 €.");
    expect(out).toContain("= 6,18 €");
    expect(out).not.toContain("7,17");
  });

  it("an answer that already states the total gets no second total", async () => {
    const out = await turn(listState(SVEZE), "Sveže mleko 1,19 € in jajca 4,99 €: skupaj 6,18 €.");
    expect(out).not.toContain("Skupaj za ves seznam");
    expect(out.match(/6,18/g)).toHaveLength(1);
  });

  it("basketTotalNote: one line → nothing; the total said in any form → nothing", () => {
    const line = (name: string, cents: number) => ({ name, packs: 1, unit_cents: cents, line_cents: cents }) as never;
    const data = { lines: [line("A", 119), line("B", 499)], total_cents: 618, partial: false } as never;
    expect(basketTotalNote(data, "Skupaj 6.18 EUR.")).toBeNull();
    expect(basketTotalNote({ ...(data as object), lines: [line("A", 119)] } as never, "A stane 1,19 €.")).toBeNull();
    expect(basketTotalNote(data, "A stane 1,19 €.")).toBe("Skupaj za ves seznam: A 1,19 € + B 4,99 € = 6,18 €.");
  });
});

describe("R7-5d/h »A ali/al B, kaj je ceneje« is a comparison that names both products with both pack prices", () => {
  const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426"; // 4,69 €
  const VIOLETA = "violeta-toaletni-papir-strong-soft-mega0826"; // 5,39 €
  const ask = async (text: string, answer: string, now: string) => {
    const engine = createV2Engine({ client: textClient(answer), sessionStore: new InMemorySessionStore(), log: () => {} });
    const events: EngineEvent[] = [];
    for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: true, savedProductIds: [], now: new Date(now) })) events.push(e);
    return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
  };

  it("compareParts: two kind words, kter-, al / oz., a cheaper word with two sides, an embedded question", () => {
    expect(compareParts(fold("Kateri toaletni papir je cenejši, Paloma ali Violeta?"))).toEqual(["toaletni papir paloma", "toaletni papir violeta"]);
    expect(compareParts(fold("Kteri toaletn papir je cenejsi, paloma al violeta?"))).toEqual(["toaletn papir paloma", "toaletn papir violeta"]);
    expect(compareParts(fold("paloma al violeta wc papir, kaj je ceneje"))).toEqual(["paloma", "violeta wc papir"]);
    expect(compareParts(fold("sveze al trajno mleko, kaj je ceneje"))).toEqual(["sveze", "trajno mleko"]);
    expect(compareParts(fold("Je cenejši toaletni papir Paloma ali Violeta?"))).toEqual(["toaletni papir paloma", "violeta"]);
    expect(compareParts(fold("Zmanjkalo nam je toaletnega papirja. Kateri je cenejši, Paloma ali Violeta?"))).toEqual(["paloma", "violeta"]);
    expect(compareParts(fold("Paloma oz. Violeta, kaj je ceneje?"))).toEqual(["paloma", "violeta"]);
    expect(compareParts(fold("Kateri od teh je cenejši, Paloma ali Violeta?"))).toEqual(["paloma", "violeta"]);
    // Not comparisons: one side, a superlative, no cheaper word.
    expect(compareParts(fold("Kateri od teh je najcenejši?"))).toBeNull();
    expect(compareParts(fold("Katero pivo je najcenejše?"))).toBeNull();
    expect(compareParts(fold("Imate pivo ali sok?"))).toBeNull();
  });

  it("the model gave only the per-piece verdict: both pack prices are added (4,69 € and 5,39 €)", async () => {
    const out = await ask("Kateri toaletni papir je cenejši, Paloma ali Violeta?", "Na kos je cenejša Violeta.", "2026-10-30T10:00:00+01:00");
    expect(out).toContain("4,69 €");
    expect(out).toContain("5,39 €");
    expect(out).toMatch(/Paloma[^.]*4,69 €[^.]*Violeta[^.]*5,39 €|Violeta[^.]*5,39 €[^.]*Paloma[^.]*4,69 €/);
  });

  it("»paloma al violeta wc papir, kaj je ceneje« is compared the same way", async () => {
    const out = await ask("paloma al violeta wc papir, kaj je ceneje", "Cenejša je Paloma.", "2026-10-30T10:00:00+01:00");
    expect(out).toContain("4,69 €");
    expect(out).toContain("5,39 €");
  });

  it("comparePricesNote: every pack price said → nothing; archive wording in archive mode", () => {
    const row = (product_id: string, name: string, cents: number) => ({ product_id, name, pack_price_cents: cents, offer: { offer_id: `o-${product_id}`, price_cents: cents } });
    const data = { products: [row(PALOMA, "Paloma", 469), row(VIOLETA, "Violeta", 539)] } as never;
    expect(comparePricesNote(data, "Paloma stane 4,69 €, Violeta 5,39 €.", false)).toBeNull();
    expect(comparePricesNote(data, "Paloma stane 4,69 €.", false)).toBe("Cena pakiranja: Paloma 4,69 €, Violeta 5,39 €.");
    expect(comparePricesNote(data, "", true)).toBe("Cene pakiranj v arhivskem katalogu: Paloma 4,69 €, Violeta 5,39 €.");
    expect(comparePricesNote({ products: [row(PALOMA, "Paloma", 469)] } as never, "", false)).toBeNull();
  });
});

describe("R7-5h a store-restricted offer keeps its restriction in a short answer", () => {
  const ORADA = "ocisceina-orada-sveza-postrezno-4426"; // 12,99 €, »velja v trgovinah z ribarnico«
  const ask = async (text: string, answer: string) => {
    const engine = createV2Engine({ client: textClient(answer), sessionStore: new InMemorySessionStore(), log: () => {} });
    const events: EngineEvent[] = [];
    for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00+01:00") })) events.push(e);
    return events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
  };

  it("the model priced the orada without the fish-counter condition: the engine adds it", async () => {
    const out = await ask("Koliko stane orada?", "Očiščena orada stane 12,99 €.");
    expect(out).toContain("12,99 €");
    expect(out).toMatch(/Omejitev ponudbe \(Očiščena orada\): Ponudba svežih postrežnih rib velja v trgovinah z ribarnico\./);
  });

  it("an answer that already names the fish counter gets no second note", async () => {
    const out = await ask("Koliko stane orada?", "Očiščena orada stane 12,99 € (samo v trgovinah z ribarnico).");
    expect(out).not.toContain("Omejitev ponudbe");
  });

  it("restrictionNote: unrestricted or already-said → nothing; store names keep their case; archive wording", () => {
    const orada = [{ productId: ORADA, offerId: `offer-${ORADA}` }];
    expect(restrictionNote(orada, "Orada je na voljo pri ribarnici.", false)).toBeNull();
    expect(restrictionNote([{ productId: "sveze-mleko-spar-3-5-pet-1l-4426", offerId: "offer-sveze-mleko-spar-3-5-pet-1l-4426" }], "", false)).toBeNull();
    const sopek = [{ productId: "sopek-nageljnov-4426", offerId: "offer-sopek-nageljnov-4426" }];
    expect(restrictionNote(sopek, "", false)).toMatch(/: V INTERSPARIH in hipermarketih SPAR\.$/);
    expect(restrictionNote(sopek, "Šopek je v akciji v Intersparu.", false)).toBeNull();
    expect(restrictionNote(orada, "", true)).toBe("Omejitev ponudbe v arhivskem katalogu (Očiščena orada): Ponudba svežih postrežnih rib velja v trgovinah z ribarnico.");
  });
});

describe("R7-5b/c misspelt and colloquial category words resolve to the category; no false »ni v katalogih«", () => {
  const index = async () => brandIndex(catalogProducts);
  const ask = async (text: string, answer: string) => {
    const engine = createV2Engine({ client: textClient(answer), sessionStore: new InMemorySessionStore(), log: () => {} });
    const events: EngineEvent[] = [];
    for await (const e of engine.run({ userId: "u", conversationId: "c", turnId: "t", text, history: [], spPlus: true, savedProductIds: [], now: new Date(`${ASOF}T10:00:00+01:00`) })) events.push(e);
    const text_ = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("");
    const cards = events.flatMap((e) => (e.type === "block" && e.block.type === "products" ? e.block.offerIds : []));
    return { text: text_, cards };
  };

  it("categoryTypo: a near miss of one category stem, or a colloquial word, is re-spelled as the category word", async () => {
    expect((await categoryTypo("Kaj je slatkega v akciji?", index))?.query).toBe("Kaj je sladko v akciji?");
    expect((await categoryTypo("nekaj sldkega", index))?.category).toBe("sladko");
    expect((await categoryTypo("Kaj imate za pucat?", index))?.query).toBe("Kaj imate za cistila?");
    expect((await categoryTypo("Kaj mate za spucat kopalnico", index))?.category).toBe("cistila");
    expect((await categoryTypo("čistla", index))?.category).toBe("cistila");
  });

  it("categoryTypo: catalog words, category words, meals and short words are left alone", async () => {
    for (const q of ["sladkega", "slana", "omara", "pite", "večer", "mleko", "jogurti", "kosilo za 4", "cokolado lint", "kruha", "otroke", "testenine", "sladkorja", "solata", "salama"]) {
      expect(await categoryTypo(q, index), q).toBeNull();
    }
  });

  it("categoryAsk / deniesCategory: a bare denial or one naming the category denies it; another product does not", () => {
    const a = categoryAsk("Kaj imate za cistila?")!;
    expect(a.categories).toEqual(["cistila"]);
    expect(categoryAsk("Kaj bi skuhal za kosilo?")).toBeNull();
    expect(deniesCategory("Ni v katalogih.", a.categories, a.stems)).toBe(true);
    expect(deniesCategory("Čistil žal ni v ponudbi", a.categories, a.stems)).toBe(true);
    expect(deniesCategory("kokosovega mleka ni v katalogih", a.categories, a.stems)).toBe(false);
  });

  it("a denial of a brand / kind within the found category stands (»Barcaffè kave v zrnu ni« with only ground coffee found)", () => {
    const k = categoryAsk("Imate Barcaffe kavo v zrnu?")!;
    expect(k.categories).toContain("kava");
    expect(deniesCategory("Barcaffè kave v zrnu ni v katalogih", k.categories, k.stems)).toBe(false);
    expect(deniesCategory("kave v zrnu žal ni", k.categories, k.stems)).toBe(false);
    expect(deniesCategory("Kave ni v katalogih.", k.categories, k.stems)).toBe(true);
    // A diet or price limit narrows it too: »Kruha brez glutena ni« with ordinary bread found is true.
    const b = categoryAsk("Imate kruh brez glutna?")!;
    expect(deniesCategory("Kruha brez glutena v katalogih SPAR ni", b.categories, b.stems)).toBe(false);
    expect(deniesCategory("Kruha v katalogih ni", b.categories, b.stems)).toBe(true);
    const p = categoryAsk("Pivo do 1 evra?")!;
    expect(deniesCategory("Piva do 1 € v katalogih ni", p.categories, p.stems)).toBe(false);
    const l = new TurnLedger(ASOF);
    l.setCategoryHits({ ...k, count: 3 });
    expect(flagged("Barcaffè kave v zrnu v katalogih ni, na voljo je mleta Barcaffè Classic XXL.", l)).toEqual([]);
    expect(flagged("Ni v katalogih.", l).join()).toMatch(/kategorije »kava«/);
  });

  it("validator: »Ni v katalogih.« with cleaners found is a violation; without category hits, or for an expired offer, it is not", () => {
    const l = new TurnLedger(ASOF);
    expect(flagged("Ni v katalogih.", l)).toEqual([]);
    l.setCategoryHits({ categories: ["cistila"], stems: ["cistil", "puca"], count: 5 });
    expect(flagged("Ni v katalogih.", l).join()).toMatch(/kategorije »cistila«/);
    expect(flagged("Žal za pucat nimamo ničesar.", l).join()).toMatch(/ne trdi, da jih ni/);
    expect(flagged("Trenutno ni veljavnega kataloga.", l)).toEqual([]);
    expect(flagged("Kokosovega mleka ni v katalogih.", l)).toEqual([]);
  });

  it("»Kaj je slatkega v akciji?« lists sweets, not cream or wine named »sladka«", async () => {
    const { text, cards } = await ask("Kaj je slatkega v akciji?", "Ni v katalogih.");
    expect(text).not.toMatch(/^Ni v katalogih/);
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.some((id) => /smetana|vino/.test(id))).toBe(false);
    expect(cards.some((id) => /keksi|slascic|puding|torta|cokolad|lino-lada/.test(id))).toBe(true);
  });

  it("»Kaj imate za pucat?« answered »Ni v katalogih.« by the model: the denial is dropped and cleaners are shown", async () => {
    const { text, cards } = await ask("Kaj imate za pucat?", "Ni v katalogih.");
    expect(text).not.toContain("Ni v katalogih");
    expect(cards.some((id) => /cistil/.test(id))).toBe(true);
  });
});
