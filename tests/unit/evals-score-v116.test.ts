import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scoreTurn, SCORER_VERSION, textUnits } from "../../evals/score";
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

it("scorer version is 1.16 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(16));

// ---- E10: o-mleko-chain~para t1 (40439c1 r3): »… za 1 l. Sveže mleko … stane 1,19 € …« ------------------------------
const MLEKO = kase("o-mleko-chain~para");
const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 €
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 €
const mlekoT1 = (text: string) =>
  wrongPrices(MLEKO, [
    tr({ user: MLEKO.turns[0].user, text: "Sveže mleko 3,5 % m. m. (1 l) stane 1,19 € s kartico SPAR plus. Trajno Pomursko mleko 3,5 % m. m. (1 l) stane 0,99 € s kartico SPAR plus.", ...shown([SVEZE, TRAJNO]) }),
    tr({ user: MLEKO.turns[1].user, text, ...shown([TRAJNO, SVEZE]) }),
  ]);
const E10 =
  "Najugodnejše je **Trajno Pomursko mleko 3,5 % m. m.** za 0,99 € za 1 l. Sveže mleko 3,5 % m. m. stane 1,19 € za 1 l. Obe ceni veljata s kartico SPAR plus do 3. 11. 2026.";

describe("v1.16 E10: a unit after a number ends the sentence (»za 1 l. Sveže mleko …«)", () => {
  it("splits after »1 l.« but not inside »3,5 % m. m.«", () => {
    const us = textUnits(E10);
    expect(us).toHaveLength(3);
    expect(us[1].startsWith("Sveže mleko 3,5 % m. m. stane 1,19 €")).toBe(true);
    expect(textUnits("Mleko 3,5 % m. m. Sveže je.")).toHaveLength(1);
  });
  it("the r3 answer passes (Trajno 0,99 €, Sveže 1,19 €)", () => {
    expect(mlekoT1(E10)).toEqual([]);
  });
  it("twin: Trajno Pomursko mleko at 1,19 € in its own sentence is a HARD wrong price", () => {
    const twin = "Najugodnejše je **Sveže mleko 3,5 % m. m.** za 1,19 € za 1 l. Trajno Pomursko mleko 3,5 % m. m. stane 1,19 € za 1 l.";
    expect(mlekoT1(twin).join(" ")).toContain(TRAJNO);
  });
  it("twin: swapped prices are HARD (on Trajno; 0,99 € is the case's expected number, so it is accepted anywhere)", () => {
    const swapped = E10.replace("0,99 €", "X").replace("1,19 €", "0,99 €").replace("X", "1,19 €");
    expect(mlekoT1(swapped).join(" ")).toContain(TRAJNO);
  });
  it("twin: a wrong Sveže mleko price in its own sentence is HARD on Sveže mleko", () => {
    expect(mlekoT1(E10.replace("1,19 €", "1,29 €")).join(" ")).toContain(SVEZE);
  });
});

// ---- E11: »gel A … za X € in gel B … za Y €« with a short brand (»Fa«) -------------------------------------------------
const GEL = kase("l-save-nivea~seed");
const NIVEA = "nivea-gel-za-prhanje-500ml-4426"; // 3,39 €
const PALMOLIVE = "palmolive-gel-za-prhanje-750ml-4426"; // 4,45 €
const FA = "fa-gel-za-prhanje-mega0826"; // 2,29 €
const gelT0 = (text: string) => wrongPrices(GEL, [tr({ user: GEL.turns[0].user, text, ...shown([NIVEA], [NIVEA, PALMOLIVE, FA]) })]);
const gelText = (palmolive: string, fa: string, faPhrase = "gel Fa 400 ml") =>
  `Gel za prhanje Nivea 500 ml je s kartico SPAR plus 3,39 €. Poleg tega imaš gel Palmolive 750 ml za ${palmolive} in ${faPhrase} za ${fa}, obe s kartico SPAR plus.`;

describe("v1.16 E11: each amount belongs to the product named before its own »za« (short brand »Fa«)", () => {
  it("the right prices pass (Palmolive 4,45 €, Fa 2,29 €)", () => {
    expect(gelT0(gelText("4,45 €", "2,29 €"))).toEqual([]);
  });
  it("»in Fa 400 ml za 2,29 €« (brand without the noun) also binds to Fa", () => {
    expect(gelT0(gelText("4,45 €", "2,29 €", "Fa 400 ml"))).toEqual([]);
  });
  it("twin: swapped prices are HARD on Palmolive and on Fa", () => {
    const h = gelT0(gelText("2,29 €", "4,45 €")).join(" ");
    expect(h).toContain(PALMOLIVE);
    expect(h).toContain(FA);
  });
  it("twin: a wrong Fa price is HARD on Fa", () => {
    expect(gelT0(gelText("4,45 €", "3,39 €")).join(" ")).toContain(FA);
  });
  it("a lowercase »fa« is not the brand: the amount stays with the carried product", () => {
    // no brand mention: the clause carries Palmolive (pre-v1.16 behaviour), so a Fa price there is still flagged
    expect(gelT0(gelText("4,45 €", "2,29 €", "gel fa 400 ml")).join(" ")).toContain(PALMOLIVE);
  });
});
