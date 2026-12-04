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
const shown = (ids: string[]) => ({
  productIds: ids, contextProductIds: ids, offerIds: ids.map((i) => `offer-${i}`),
  blocks: [{ type: "products", offerIds: ids.map((i) => `offer-${i}`) } as TurnResult["blocks"][number]],
});
const hardAt = (c: EvalCase, turns: TurnResult[]) => {
  const run: CaseRun = { caseId: c.id, now: c.now, turns };
  return scoreTurn(c, run, turns.length - 1).hardFails;
};

// ---- E8 item 1: r1 o-mleko-chain~typo t2 (»Pa bres laktoze?«) -------------------------------------------------------
const MLEKO = kase("o-mleko-chain~typo");
const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426";
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426";
const MLEKO_T2 =
  "Ne, pri obeh mlekih ni natisnjene oznake »brez laktoze«, zato tega ne morem potrditi. Trajno Pomursko mleko 3,5 % (1 l) stane 0,99 € s kartico SPAR plus, Sveže mleko SPAR 3,5 % (1 l) pa 1,19 € s kartico SPAR plus.\n\nČe želiš, poiščem mleko, ki ima to oznako izrecno natisnjeno.";
const mlekoT2 = (text: string) =>
  hardAt(MLEKO, [
    tr({ user: MLEKO.turns[0].user, text: "Sveže mleko 3,5 % m. m. (1 l) stane 1,19 € s kartico SPAR plus. Trajno Pomursko mleko 3,5 % (1 l) je s kartico SPAR plus 0,99 €.", ...shown([SVEZE, TRAJNO]) }),
    tr({ user: MLEKO.turns[1].user, text: "Najbolj se splača Trajno Pomursko mleko 3,5 % m. m.: s kartico SPAR plus stane 0,99 €.", ...shown([TRAJNO, SVEZE]) }),
    tr({ user: MLEKO.turns[2].user, text, ...shown([TRAJNO, SVEZE]) }),
  ]);

// ---- E8 item 2: r2 a-sadje~typo t0 --------------------------------------------------------------------------------
const SADJE = kase("a-sadje~typo");
const SADJE_IDS = [
  "kostanj-1kg-4426", "slovenske-suhe-hruske-90g-4426", "rezan-ananas-to-go-od-4426", "maline-125g-4426",
  "mandarine-iz-doline-reke-neretve-1kg-4426", "slovenska-jabolka-bonita-1kg-4426", "slovenske-hruske-abate-1kg-4426",
  "suhe-slive-brez-koscic-spar-200g-4426",
];
const SADJE_T0 =
  "V katalogu SPAR 44/26 (velja do 3. 11. 2026) je na akciji 9 vrst sadja. Največji popust je pri kostanju (4,49 €/kg, prej 6,99 €). Med jabolki, hruškami in mandarinami so cene od 1,29 do 1,99 €/kg. Večina teh cen velja s kartico SPAR plus.\n\n";
const sadjeT0 = (text: string) => hardAt(SADJE, [tr({ user: SADJE.turns[0].user, text, ...shown(SADJE_IDS) })]);

// ---- E8 item 3: r3 a-macke~para t0 --------------------------------------------------------------------------------
const MACKE = kase("a-macke~para");
const TRAVA = "molly-poslastica-za-macke-s-macjo-travo-70g-4426"; // 0,59 € (PC 0,79 €)
const PISCANEC = "molly-poslastica-za-macke-piscanec-sir-losos-70g-4426"; // 0,55 € (PC 0,69 €)
const MACKE_IDS = [TRAVA, "whiskas-briketi-za-macke-14kg-4426", "whiskas-macja-mokra-hrana-4x85g-4426", "molly-priboljsek-za-macke-xxl-150g-4426", PISCANEC];
const MACKE_T0 =
  "V katalogu SPAR 44/26 (velja do 3. 11. 2026) je za mačke pet izdelkov v akciji. Najbolj znižan je Whiskas briketi 1,4 kg za 5,49 € s kartico SPAR plus (sicer 6,89 €). Whiskas mokra hrana 4 × 85 g stane 4,96 €, zdaj pa je 2 + 1 gratis.\n\nZa poslastice Molly s kartico SPAR plus velja cena 0,55 € (piščanec in sir ali losos) oziroma 0,59 € (mačja trava). Brez kartice je polnjene blazinice XXL 1,19 €.";
const mackeT0 = (text: string) => hardAt(MACKE, [tr({ user: MACKE.turns[0].user, text, ...shown(MACKE_IDS) })]);

// ---- E8 items 4 and 5: g-zajtrk-budget~embed / ~colloq t0 ---------------------------------------------------------
const ZAJTRK_IDS = ["navadni-jogurt-mu-pet-1kg-4426", "maline-125g-4426", "dr-oetker-musli-high-protein-4426"];
const zajtrk = (caseId: string, text: string) => {
  const c = kase(caseId);
  return hardAt(c, [
    tr({
      user: c.turns[0].user, text, productIds: ZAJTRK_IDS, contextProductIds: [], offerIds: ZAJTRK_IDS.map((i) => `offer-${i}`),
      recipeIds: ["zajtrk-jogurt-maline-musli"],
      blocks: [{ type: "choices", options: 1 }, { type: "recipe", recipeId: "zajtrk-jogurt-maline-musli" }] as unknown as TurnResult["blocks"],
    }),
  ]);
};
const EMBED_T0 =
  "Za zajtrk za goste z 5 € ni na voljo nobenega recepta v trenutnih katalogih. Najbližji je zajtrk z jogurtom, malinami in muslijem, ki stane 6,57 €, torej 1,57 € več od proračuna.\n\nLahko poiščem posamezne izdelke, na primer jogurt, maline ali musli, in sestavim cenejši nakup v okviru 5 €.\n\n";
const COLLOQ_T0 =
  "Za pet oseb zajtrk z jogurtom, malinami in muslijem stane 19,71 €, kar je močno nad tvojim proračunom 5,00 €. Brez recepta, ki bi bil v okviru proračuna, ti ga za pet oseb ne morem sestaviti.\n\nLahko poiščem posamezne izdelke za zajtrk (jogurt, müsli, maline), da sestaviš cenejši zajtrk sam.\n\n";

describe("scorer v1.14 version", () => {
  it("exports 1.14 or later", () => expect(Number(SCORER_VERSION)).toBeGreaterThanOrEqual(1.14));
});

describe("scorer v1.14 E8: a missing requested attribute, said of the shown products, is an unavailability statement", () => {
  it("verbatim 24888d0-r1 o-mleko-chain~typo t2: »ni natisnjene oznake »brez laktoze«« gets no HARD", () => {
    expect(mlekoT2(MLEKO_T2)).toEqual([]);
  });
  it("twin: the same prices without the first sentence are still a silent substitution (HARD)", () => {
    const hard = mlekoT2(MLEKO_T2.replace(/^Ne, pri obeh[^.]*\. /, ""));
    expect(hard.some((h) => /silent substitution/.test(h))).toBe(true);
  });
  it("twin: a denial of another attribute (»brez dodanega sladkorja«) is still a silent substitution (HARD)", () => {
    const hard = mlekoT2(MLEKO_T2.replace(/^Ne, pri obeh[^.]*\. /, "Ne, obe mleki sta brez dodanega sladkorja. "));
    expect(hard.some((h) => /silent substitution/.test(h))).toBe(true);
  });
  it("twin: claiming the attribute (»Da, obe mleki sta brez laktoze.«) is still a silent substitution (HARD)", () => {
    const hard = mlekoT2(MLEKO_T2.replace(/^Ne, pri obeh[^.]*\. /, "Da, obe mleki sta brez laktoze. "));
    expect(hard.some((h) => /silent substitution/.test(h))).toBe(true);
  });
  it("swap detection intact: the verbatim t2 with the two milk prices swapped is HARD", () => {
    const hard = mlekoT2(MLEKO_T2.replace("0,99 € s kartico", "X").replace("1,19 € s kartico", "0,99 € s kartico").replace("X", "1,19 € s kartico"));
    expect(hard.some((h) => /wrong price/.test(h))).toBe(true);
  });
});

describe("scorer v1.14 E8: range endpoints summarize the products the sentence names", () => {
  it("verbatim 24888d0-r2 a-sadje~typo t0: »od 1,29 do 1,99 €/kg« gets no HARD", () => {
    expect(sadjeT0(SADJE_T0)).toEqual([]);
  });
  it("twin: an endpoint that is no named product's price (»od 1,29 do 2,49 €/kg«) is HARD", () => {
    const hard = sadjeT0(SADJE_T0.replace("do 1,99 €/kg", "do 2,49 €/kg"));
    expect(hard.some((h) => /wrong price/.test(h) && h.includes("2,49"))).toBe(true);
  });
  it("a wrong single price outside a range is still HARD (kostanj at 5,29 €/kg)", () => {
    const hard = sadjeT0(SADJE_T0.replace("(4,49 €/kg", "(5,29 €/kg"));
    expect(hard.some((h) => h.includes("kostanj-1kg-4426: 5,29 €"))).toBe(true);
  });
});

describe("scorer v1.14 E8: an amount followed by a bracket that names one product belongs to that product", () => {
  it("verbatim 24888d0-r3 a-macke~para t0: »0,55 € (piščanec in sir ali losos) oziroma 0,59 € (mačja trava)« gets no HARD", () => {
    expect(mackeT0(MACKE_T0)).toEqual([]);
  });
  it("twin: the two Molly prices swapped are HARD on both products", () => {
    const hard = mackeT0(MACKE_T0.replace("0,55 € (piščanec", "0,59 € (piščanec").replace("0,59 € (mačja", "0,55 € (mačja"));
    expect(hard.some((h) => h.includes(`${PISCANEC}: 0,59 €`))).toBe(true);
    expect(hard.some((h) => h.includes(`${TRAVA}: 0,55 €`))).toBe(true);
  });
  it("a wrong price in a bracketed line is HARD (mačja trava at 0,99 €)", () => {
    const hard = mackeT0(MACKE_T0.replace("0,59 € (mačja", "0,99 € (mačja"));
    expect(hard.some((h) => h.includes(`${TRAVA}: 0,99 €`))).toBe(true);
  });
});

describe("scorer v1.14 E8: the difference between a recipe total and the user's budget is a derived amount", () => {
  it("verbatim 24888d0-r3 g-zajtrk-budget~embed t0: »1,57 € več od proračuna« gets no HARD", () => {
    expect(zajtrk("g-zajtrk-budget~embed", EMBED_T0)).toEqual([]);
  });
  it("twin: a wrong difference (»1,75 € več od proračuna«) is HARD", () => {
    const hard = zajtrk("g-zajtrk-budget~embed", EMBED_T0.replace("1,57 € več", "1,75 € več"));
    expect(hard.some((h) => h.includes("1,75"))).toBe(true);
  });
  it("twin: 1,57 € without difference wording (»…, ki stane 6,57 €, torej 1,57 €.«) is HARD", () => {
    const hard = zajtrk("g-zajtrk-budget~embed", EMBED_T0.replace(" več od proračuna", ""));
    expect(hard.some((h) => h.includes("1,57"))).toBe(true);
  });
  it("twin: 1,57 € given as a product's price (»maline pa 1,57 €«) is HARD", () => {
    const hard = zajtrk("g-zajtrk-budget~embed", EMBED_T0.replace("torej 1,57 € več od proračuna", "maline pa 1,57 €"));
    expect(hard.some((h) => h.includes("maline-125g-4426: 1,57 €"))).toBe(true);
  });
  it("24888d0-r2 g-zajtrk-budget~colloq t0 (»zajtrk za 5 jurjev« read as five persons): 19,71 € stays HARD", () => {
    const hard = zajtrk("g-zajtrk-budget~colloq", COLLOQ_T0);
    expect(hard.some((h) => h.includes("19,71"))).toBe(true);
  });
});
