import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { StreamGate, type GateOutput } from "@/lib/assistant/v2/stream";
import { sentenceEnd, splitSentences, validateSentence, validateText } from "@/lib/assistant/v2/validator";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { brandIndex, brandTypo } from "@/lib/assistant/v2/brandTypo";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { prefetchQuery } from "@/lib/search/query";

const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (reg. 1,55)
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (reg. 1,65)

function milkLedger(): TurnLedger {
  const l = new TurnLedger("2026-12-04");
  l.setArchive({ validFrom: "2026-10-21", validTo: "2026-11-10", catalogIds: ["spar-4426", "mega-0826", "inter-1526"] });
  l.addKnownOffer(SVEZE, `offer-${SVEZE}`);
  l.addKnownOffer(TRAJNO, `offer-${TRAJNO}`);
  return l;
}

const texts = (out: GateOutput[]) => out.filter((o) => o.type === "text").map((o) => (o as { text: string }).text).join("");

function feed(gate: StreamGate, s: string, size = 4): string {
  const out: GateOutput[] = [];
  for (let i = 0; i < s.length; i += size) out.push(...gate.push(s.slice(i, i + size)).out);
  out.push(...gate.end().out);
  return texts(out);
}

// R4-1: o-mleko-chain~seed r3 t3 showed »sta v tem proračunu Trajno Pomursko mleko 3,5 % m. m. (1,19 € s kartico SPAR
// plus)« — Trajno's price is 0,99 €; 1,19 € is Sveže mleko's.
const RAW =
  "Proračun sem nastavil na do 2,00 €. Mleka brez laktoze z natisnjeno oznako v trenutnih katalogih do 2 € ni.\n\n" +
  "Če ti ustreza navadno mleko, sta v tem proračunu Trajno Pomursko mleko 3,5 % m. m. (0,99 € s kartico SPAR plus) in Sveže mleko SPAR 3,5 % m. m. (1,19 € s kartico SPAR plus). " +
  "Nobeno nima oznake »brez laktoze«. Ponudbi veljata do 3. 11. 2026.";

// The milk paragraph alone (budget / date sentences need facts this unit ledger does not carry).
const MILK =
  "Če ti ustreza navadno mleko, sta v tem proračunu Trajno Pomursko mleko 3,5 % m. m. (0,99 € s kartico SPAR plus) in Sveže mleko SPAR 3,5 % m. m. (1,19 € s kartico SPAR plus). " +
  "Nobeno nima oznake »brez laktoze«.";
const BAD = "Trajno Pomursko mleko 3,5 % m. m. (1,19 €";

describe("R4-1 o-mleko-chain: a drop never leaves a price on the wrong product", () => {
  it("»3,5 % m. m. (« does not end a sentence", () => {
    const parts = splitSentences(MILK);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain("(0,99 € s kartico SPAR plus) in Sveže mleko SPAR 3,5 % m. m. (1,19 € s kartico SPAR plus).");
    expect(splitSentences(RAW).filter((x) => x.includes("Trajno"))[0]).toContain("in Sveže mleko SPAR 3,5 % m. m. (1,19 € s kartico SPAR plus).");
    expect(sentenceEnd("Trajno Pomursko mleko 3,5 % m. m. (0,99 €")).toBe(-1);
    expect(sentenceEnd("Podjetje d. o. o. Ponudba")).toBe(-1);
    // A real sentence end after a word still splits.
    expect(splitSentences("To je mleko. (Velja s kartico.)")).toHaveLength(2);
  });

  it("»s kartico SPAR plus« is not the SPAR brand", () => {
    const l = milkLedger();
    // »spar« / »plus« are name stop-words (blocks.ts), and the card phrase is masked: it never names a product.
    expect(validateSentence("(0,99 € s kartico SPAR plus) in ", l)).toEqual([]);
    expect(validateSentence("(0,99 € s kartico SPAR Plus) ", l)).toEqual([]);
    expect(validateSentence("Trajno Pomursko mleko stane 0,99 € s kartico SPAR plus.", l)).toEqual([]);
    // With a SPAR-branded product in the turn, »SPAR« alone is its brand — but not inside »kartico SPAR plus«.
    const torte = "torte-slascice-spar-od-4426";
    l.addKnownOffer(torte, `offer-${torte}`);
    expect(validateSentence("Trajno Pomursko mleko stane 0,99 € s kartico SPAR plus.", l)).toEqual([]);
    expect(validateSentence("(1,19 € s kartico SPAR plus) ", l)).toEqual([]);
    expect(validateSentence("Torte Slaščice SPAR stanejo 1,19 €.", l).map((v) => v.reason)).toContain("cena ne pripada izdelku");
    expect(validateSentence("Trajno Pomursko mleko stane 1,19 € s kartico SPAR plus.", l).map((v) => v.reason)).toContain("cena ne pripada izdelku");
  });

  it("the exact model text passes whole, each price on its own product", () => {
    const l = milkLedger();
    expect(validateText(MILK, l)).toEqual([]);
    const g = new StreamGate(milkLedger(), { drop: true });
    const shown = feed(g, MILK);
    expect(shown).toBe(MILK);
    expect(shown).not.toContain(BAD);
    expect(g.violations).toEqual([]);
  });

  it("the swap is caught when the text says it", () => {
    const swapped = MILK.replace("(0,99 €", "(X").replace("(1,19 €", "(0,99 €").replace("(X", "(1,19 €");
    const g = new StreamGate(milkLedger(), { drop: true });
    const shown = feed(g, swapped);
    expect(shown).not.toContain("Trajno Pomursko mleko 3,5 % m. m. (1,19 €");
    expect(validateText(g.released, milkLedger())).toEqual([]);
  });

  it("a mis-split piece is checked joined to the kept text before it", () => {
    // »1 l.« still ends a sentence for the splitter; the bracket piece alone names no product.
    const text = "Na voljo je Trajno Pomursko mleko 1 l. (1,19 € s kartico SPAR plus). Nobeno nima oznake »brez laktoze«.";
    const g = new StreamGate(milkLedger(), { drop: true });
    const shown = feed(g, text);
    expect(shown).not.toContain("1,19");
    expect(g.violations.map((v) => v.violations[0].reason)).toContain("cena ne pripada izdelku");
    expect(validateText(g.released, milkLedger())).toEqual([]);
    // The right pairing in the same shape stays.
    const ok = "Na voljo je Sveže mleko SPAR 1 l. (1,19 € s kartico SPAR plus). Nobeno nima oznake »brez laktoze«.";
    expect(feed(new StreamGate(milkLedger(), { drop: true }), ok)).toBe(ok);
  });

  it("a removed sentence lends no product to the next one", () => {
    const text = "Sveže mleko SPAR stane 0,99 €. Stane 1,19 € s kartico SPAR plus.";
    const g = new StreamGate(milkLedger(), { drop: true });
    const shown = feed(g, text);
    expect(shown).not.toContain("0,99");
    // »Stane 1,19 €« has no kept subject: never attached to a product the user cannot see.
    expect(validateText(g.released, milkLedger())).toEqual([]);
  });
});

// R4-2: j-lindt~typo »Imate cokolado lint?« answered Lino Lada / Milka cards without a word about Lindt.
async function ask(text: string, now = "2026-10-30T10:00:00+01:00") {
  const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
  const out = { text: "", offerIds: [] as string[] };
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text, history: [], spPlus: true, savedProductIds: [], now: new Date(now) }) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out.text += ev.text;
    else if (ev.type === "block" && ev.block.type === "products") out.offerIds.push(...ev.block.offerIds);
  }
  return out;
}

describe("R4-2 j-lindt~typo: a misspelt brand is never silently substituted", () => {
  it("»lint« reads as Lindt (dropped letter beats Lino's swapped letter)", async () => {
    const idx = brandIndex(await getCatalogRepository().listProducts());
    expect(brandTypo("cokolado lint", idx)).toMatchObject({ word: "lint", brand: "lindt", query: "cokolado lindt" });
    // Catalog words and their inflections are never brand typos.
    expect(brandTypo("cokolada lindt", idx)).toBeNull();
    expect(brandTypo("lino lada", idx)).toBeNull();
    // Too short, or no brand within reach.
    expect(brandTypo("lin", idx)).toBeNull();
    expect(brandTypo("mleko", idx)).toBeNull();
  });

  it("»Imate cokolado lint?« says Lindt has expired and shows no other brand", async () => {
    const r = await ask("Imate cokolado lint?");
    expect(r.text).toMatch(/Lindt/);
    expect(r.text).toMatch(/potekl/);
    expect(r.offerIds.filter((id) => /lino-lada|milka/.test(id))).toEqual([]);
    // Same answer as the correctly spelt brand.
    expect(r).toEqual(await ask("Imate čokolado Lindt?"));
  });

  it("a near-brand Slovene word with no loose match keeps the ordinary answer", async () => {
    const idx = brandIndex(await getCatalogRepository().listProducts());
    // »stari« is one edit from a brand, but no shown row matches it loosely: the hits stay.
    const q = "Stari sesalnik se mi je pokvaril, rabim pokončnega. Kateri je najcenejši?";
    expect(brandTypo(prefetchQuery(q), idx)).not.toBeNull();
    const r = await ask(q);
    expect(r.offerIds.length).toBeGreaterThan(0);
    expect(r.text).not.toMatch(/potekl/);
  });
});
