import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scoreTurn, SCORER_VERSION } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };
const kase = (id: string) => dev.cases.find((x) => x.id === id)!;
const shown = (ids: string[], context: string[] = ids) => ({
  productIds: ids, contextProductIds: context, offerIds: ids.map((i) => `offer-${i}`),
  blocks: [{ type: "products", offerIds: ids.map((i) => `offer-${i}`) } as TurnResult["blocks"][number]],
});
const wrongPrices = (c: EvalCase, turns: TurnResult[]) => {
  const run: CaseRun = { caseId: c.id, now: c.now, turns };
  return scoreTurn(c, run, turns.length - 1).hardFails.filter((h) => /wrong price/i.test(h));
};
/** Swap two amounts in a text. */
const swap = (s: string, a: string, b: string) => s.replace(a, "\u0000").replace(b, a).replace("\u0000", b);

it("scorer version is 1.17", () => expect(SCORER_VERSION).toBe("1.17"));

// ---- 1) b-barcaffe-zrno~para t0 (20254a5 r1): »v SPAR za 19,99 € …, v DESPAR Koper za 21,59 €« ----------------------
const BARCAFFE = kase("b-barcaffe-zrno~para");
const BXXL = "barcaffe-classic-mleta-kava-xxl-4426";
const SEGA_SPAR = "segafredo-kava-v-zrnu-1kg-4426"; // spar-4426: 19,99 € (26,99 €)
const SEGA_DESPAR = "segafredo-kava-v-zrnu-selezione-crema-despar1626"; // despar-koper-1626: 21,59 € (26,99 €)
const barcaffe = (text: string) =>
  wrongPrices(BARCAFFE, [tr({ user: BARCAFFE.turns[0].user, text, ...shown([BXXL, SEGA_SPAR], [BXXL, SEGA_SPAR, SEGA_DESPAR]) })]);
const R1 =
  "Barcaffè v zrnu ni v trenutnih katalogih. Na voljo je mleta Barcaffé Classic XXL: 335 g (300 g + 35 g GRATIS) za 7,19 €, velja od 28. 10. do 3. 11. 2026 v katalogu SPAR.\n\n" +
  "Kava v zrnu v akciji je Segafredo Selezione Crema (1 kg): v SPAR za 19,99 € s kartico SPAR plus (redna cena 26,99 €), v DESPAR Koper za 21,59 € s kartico SPAR plus.";

describe("v1.17 (1): the store named in an amount's own clause narrows a tied set", () => {
  it("the r1 answer passes (SPAR 19,99 €, DESPAR Koper 21,59 €)", () => {
    expect(barcaffe(R1)).toEqual([]);
  });
  it("twin: swapped store prices are HARD on both products", () => {
    const h = barcaffe(swap(R1, "19,99 €", "21,59 €")).join(" ");
    expect(h).toContain(`${SEGA_SPAR}: 21,59 €`);
    expect(h).toContain(`${SEGA_DESPAR}: 19,99 €`);
  });
  it("twin: the DESPAR price quoted for SPAR too is HARD on the SPAR product only", () => {
    const h = barcaffe(R1.replace("19,99 €", "21,59 €"));
    expect(h).toEqual([`wrong price on product ${SEGA_SPAR}: 21,59 €`]);
  });
  it("haiku int-5a18da9 r2 b-barcaffe-zrno~embed t0: »v katalogu SPAR za 19,99 € … in v DESPAR Koper za 21,59 €« passes", () => {
    const EMBED = kase("b-barcaffe-zrno~embed");
    const embed = (text: string) => wrongPrices(EMBED, [tr({ user: EMBED.turns[0].user, text, ...shown([BXXL, SEGA_SPAR, SEGA_DESPAR]) })]);
    const H2 =
      "Barcaffè kave v zrnu v katalogih ni. Na voljo je mleta Barcaffé Classic XXL (335 g za 7,19 €, velja do 3. 11.). Če iščete zrna, sta na voljo Segafredo kavi v zrnu po 1 kg: " +
      "v katalogu SPAR za 19,99 € s kartico SPAR plus (do 3. 11.) in v DESPAR Koper za 21,59 € s kartico SPAR plus, samo v trgovini DESPAR Koper.\n\n";
    expect(embed(H2)).toEqual([]);
    // twins: swapped store prices are HARD on both; a price of neither offer is HARD
    const sw = embed(swap(H2, "19,99 €", "21,59 €")).join(" ");
    expect(sw).toContain(`${SEGA_SPAR}: 21,59 €`);
    expect(sw).toContain(`${SEGA_DESPAR}: 19,99 €`);
    expect(embed(H2.replace("19,99 €", "20,99 €")).join(" ")).toContain(`${SEGA_SPAR}: 20,99 €`);
    expect(embed(H2.replace("21,59 €", "22,59 €")).join(" ")).toContain(`${SEGA_DESPAR}: 22,59 €`);
  });
  it("»s kartico SPAR plus« is not a store: a clause without a store keeps the scope's narrowing", () => {
    const t = "Kava v zrnu v akciji je Segafredo Selezione Crema (1 kg) za 19,99 € s kartico SPAR plus, samo v trgovini DESPAR Koper.";
    expect(barcaffe(t).join(" ")).toContain(`${SEGA_DESPAR}: 19,99 €`);
  });
});

// ---- 2) e-wc-papir~para t0 (20254a5 r2): »Paloma … (0,47 € na kos), Violeta pa … (0,27 € na kos)« --------------------
const WC = kase("e-wc-papir~para");
const VIOLETA = "violeta-toaletni-papir-strong-soft-mega0826"; // 5,39 € / 20 rol = 0,27 €
const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426"; // 4,69 € / 10 = 0,47 €
const MEHCALEC = "violeta-mehcalec-mega0826";
const wc = (text: string) => wrongPrices(WC, [tr({ user: WC.turns[0].user, text, ...shown([VIOLETA, PALOMA, MEHCALEC]) })]);
const R2 =
  "Pakiranje Violete je cenejše na rolo, Paloma pa je cenejša v nakupu. Paloma stane 4,69 € za 10 rolic (0,47 € na kos), Violeta pa 5,39 € za 20 rolic (0,27 € na kos). Obe ponudbi veljata s kartico SPAR plus.\n\n" +
  "Prejšnja primerjava je zajela Mehčalec Violeta, ki ni toaletni papir, zato zanjo ne velja.\n\n\n\n" +
  "Cena pakiranja: Toaletni papir Paloma deluxe Pure white 4,69 €, Mehčalec Violeta 3,89 €.";

describe("v1.17 (2): »X …, Y pa …« starts Y's clause for a per-piece amount", () => {
  it("the r2 answer passes (Violeta 0,27 € na kos = 5,39 € / 20)", () => {
    expect(wc(R2)).toEqual([]);
  });
  it("twin: swapped per-piece amounts are HARD on both brands", () => {
    const h = wc(swap(R2, "0,47 € na kos", "0,27 € na kos")).join(" ");
    expect(h).toContain(`${PALOMA}: 0,27 €`);
    expect(h).toContain(`${VIOLETA} / ${MEHCALEC}: 0,47 €`);
  });
  it("twin: Paloma's per-piece amount quoted for Violeta is HARD on Violeta", () => {
    expect(wc(R2.replace("0,27 € na kos", "0,47 € na kos"))).toEqual([`wrong price on product ${VIOLETA} / ${MEHCALEC}: 0,47 €`]);
  });
});

// ---- 3) k-real-chain~embed t1 (20254a5 r3): »Heineken in Budweiser sta stala 1,09 € oziroma 0,79 €« -------------------
const CHAIN = kase("k-real-chain~embed");
const HEI = "heineken-svetlo-pivo-05l-4426"; // 1,09 €
const HEI0 = "heineken-brezalkoholno-pivo-0-33l-4326"; // 0,85 €
const BUD = "budweiser-brezalkoholno-pivo-05l-4426"; // 0,79 €
const BEERS = [HEI, HEI0, BUD, "tuborg-svetlo-pivo-6x05l-4426", "pivo-lasko-zlatorog-6x05-4326"];
const chainT1 = (text: string) =>
  wrongPrices(CHAIN, [
    tr({ user: CHAIN.turns[0].user, text: "Med arhivskimi akcijami sta bila dva izdelka z oznako Dobro.", ...shown(["salama-dobro-cajna-zimska-kulen-80g-4426", "kandirana-buca-hudo-dobro-1526"]) }),
    tr({ user: CHAIN.turns[1].user, text, ...shown(BEERS) }),
  ]);
const R3 =
  "Pri pivu so bile v zadnjem arhivskem katalogu te ponudbe. Heineken in Budweiser sta stala 1,09 € oziroma 0,79 € s kartico SPAR plus, Tuborg pa 6,20 € za šest 0,5-litrskih pločevink (5 + 1 GRATIS).\n\n" +
  "Zanima te brezalkoholno pivo ali le ena določena znamka?\n\n" +
  "Trenutno ni veljavnega kataloga. Cene so iz arhivskega kataloga, ki je veljal od 21. 10. 2026 do 3. 11. 2026 in niso več aktualne.";

describe("v1.17 (3): »A in B … P1 oziroma P2« maps positionally, a brand names its products as a set", () => {
  it("the r3 answer passes (Heineken 1,09 €, Budweiser 0,79 €)", () => {
    expect(chainT1(R3)).toEqual([]);
  });
  it("twin: swapped respective prices are HARD on both", () => {
    const h = chainT1(swap(R3, "1,09 €", "0,79 €")).join(" ");
    expect(h).toContain(`${HEI} / ${HEI0}: 0,79 €`);
    expect(h).toContain(`${BUD}: 1,09 €`);
  });
  it("an »in« list of equal length maps the same way", () => {
    expect(chainT1(R3.replace("oziroma", "in"))).toEqual([]);
    expect(chainT1(R3.replace("oziroma", "ter"))).toEqual([]);
    const h = chainT1(swap(R3, "1,09 €", "0,79 €").replace("oziroma", "in")).join(" ");
    expect(h).toContain(`${BUD}: 1,09 €`);
  });
  it("a list longer than the products named is not mapped (the clause binding decides)", () => {
    const h = chainT1("Budweiser je stal 1,09 € in 0,79 € s kartico SPAR plus.").join(" ");
    expect(h).toContain(`${BUD}: 1,09 €`);
  });
});

// ---- guard: o-budget-chain~para t1 (20254a5 r1): »Barcaffé (7,19 €), Segafredo v zrnu (19,99 € in 21,59 €) ter …« ----
// Each product has its own bracketed amounts; the »in« pair belongs to Segafredo, not positionally to Barcaffé/Segafredo.
const BUDGET = kase("o-budget-chain~para");
const STARBUCKS = "kava-starbucks-220ml-4426";
const GUSTO = "nescafe-kavne-kapsule-dolce-gusto-4426";
const NESCAFE = "nescafe-classic-instant-kava-200g-4426";
const budgetT1 = (text: string) =>
  wrongPrices(BUDGET, [
    tr({ user: BUDGET.turns[0].user, text: "Kava je v akciji.", ...shown([STARBUCKS, BXXL, SEGA_SPAR, NESCAFE, SEGA_DESPAR]) }),
    tr({ user: BUDGET.turns[1].user, text, ...shown([STARBUCKS, GUSTO], [STARBUCKS, GUSTO, BXXL, SEGA_SPAR, SEGA_DESPAR, NESCAFE]) }),
  ]);
const R1B =
  "V katalogih sta za do 5 € dve kavi, obe s SPAR plus kartico in veljata do 3. 11. 2026:\n\n- Kava Starbucks, 220 ml: 1,59 € (prej 2,29 €), 7,23 €/l.\n- Kavne kapsule Nescafé Dolce Gusto, različne gramature: 4,49 € (redno 6,59 €). Ne velja za Magnum in XXL pakiranja.\n\n" +
  "Popravek prejšnjega odgovora: Barcaffé (7,19 €), Segafredo v zrnu (19,99 € in 21,59 €) ter Nescafé Classic instant (6,99 €) presegajo 5 €, zato jih tokrat nisem navedel.\n\n\n\n" +
  "Omejitev ponudbe (Kava v zrnu Segafredo Selezione Crema): Samo v trgovini DESPAR Koper.";

describe("v1.17 guard: an »in« pair inside one product's bracket is not a respective list", () => {
  it("the r1 o-budget answer passes (Segafredo 19,99 € in 21,59 €)", () => {
    expect(budgetT1(R1B)).toEqual([]);
  });
  it("twin: a wrong Barcaffé price there is still HARD on Barcaffé", () => {
    expect(budgetT1(R1B.replace("7,19 €", "7,49 €")).join(" ")).toContain(`${BXXL}: 7,49 €`);
  });
  it("twin: a wrong Segafredo price in the pair is still HARD on Segafredo", () => {
    expect(budgetT1(R1B.replace("21,59 €)", "23,59 €)")).join(" ")).toContain("23,59 €");
  });
});
