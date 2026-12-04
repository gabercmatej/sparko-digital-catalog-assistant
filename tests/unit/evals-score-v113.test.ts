import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scoreTurn, SCORER_VERSION } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };
const MLEKO = dev.cases.find((x) => x.id === "o-mleko-chain~seed")!;
const shown = (ids: string[]) => ({ productIds: ids, contextProductIds: ids, offerIds: ids.map((i) => `offer-${i}`), blocks: [{ type: "products" } as TurnResult["blocks"][number]] });
const WRONG = /wrong price on product/;

const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426";
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // brand »Pomurske mlekarne«, 1,19 €
const KISLO = "kislo-mleko-zelene-doline-3-2-180g-4426";
const SMETANA = "sladka-smetana-ljubljanske-mlekarne-250ml-4426"; // brand SPAR, descriptor »Ljubljanske mlekarne«, 1,49 € (PC 2,09 €)

/** The turn shapes of add76d4-r2 o-mleko-chain~seed: turns 0, 1, 3 show Sveže and Trajno, turn 2 nothing; turn 4 shows Kislo and Smetana and says `text`. */
function wrongAtT4(text: string): string[] {
  const turns = [
    tr({ user: MLEKO.turns[0].user, text: "…", ...shown([SVEZE, TRAJNO]) }),
    tr({ user: MLEKO.turns[1].user, text: "…", ...shown([TRAJNO, SVEZE]) }),
    tr({ user: MLEKO.turns[2].user, text: "…" }),
    tr({ user: MLEKO.turns[3].user, text: "…", ...shown([TRAJNO, SVEZE]) }),
    tr({ user: MLEKO.turns[4].user, text, ...shown([KISLO, SMETANA]) }),
  ];
  const run: CaseRun = { caseId: MLEKO.id, now: MLEKO.now, turns };
  return scoreTurn(MLEKO, run, 4).hardFails.filter((h) => WRONG.test(h));
}

// Verbatim t4 of handover/logs-s5/chat/run-add76d4-r2 o-mleko-chain~seed; v1.12 flagged 1,49 € and 2,09 € on TRAJNO.
const T4 =
  "Od mleka do 2 € so v katalogu poleg obeh že prikazanih še kislo mleko in sladka smetana. Nobeden od njiju ni označen kot brez laktoze.\n\n- Kislo mleko 3,2 % m. m., 180 g (Zelene doline): 0,55 € s kartico SPAR plus, redna cena 0,69 €, velja do 3. 11. 2026.\n- Sladka smetana, 250 ml (SPAR, Ljubljanske mlekarne): 1,49 € s kartico SPAR plus, redna cena 2,09 €, velja do 3. 11. 2026.";

describe("scorer v1.13 version", () => {
  it("exports 1.13 or later", () => expect(Number(SCORER_VERSION)).toBeGreaterThanOrEqual(1.13));
});

describe("scorer v1.13 E7b: generic and manufacturer tokens never decide the binding alone", () => {
  it("verbatim add76d4-r2 t4: »(SPAR, Ljubljanske mlekarne)« keeps the smetana binding (no false HARD)", () => {
    expect(wrongAtT4(T4)).toEqual([]);
  });
  it("the same line at Trajno's 1,19 € is HARD on the smetana", () => {
    const hard = wrongAtT4(T4.replace("1,49 € s kartico SPAR plus, redna cena 2,09 €", "1,19 € s kartico SPAR plus, redna cena 2,09 €"));
    expect(hard).toHaveLength(1);
    expect(hard[0]).toContain(`${SMETANA}: 1,19 €`);
  });
  it("a line that names Trajno Pomursko at the smetana's 1,49 € is HARD on Trajno", () => {
    const text = `${T4.split("\n\n- Sladka")[0]}\n- Trajno Pomursko mleko 3,5 % m. m., 1 l (Pomurske mlekarne): 1,49 € s kartico SPAR plus, velja do 3. 11. 2026.`;
    const hard = wrongAtT4(text);
    expect(hard).toHaveLength(1);
    expect(hard[0]).toContain(`${TRAJNO}: 1,49 €`);
  });
  it("Trajno named by its brand only (»Pomurske mlekarne«, a distinctive word) at 1,49 € is still HARD", () => {
    const text = `${T4.split("\n\n- Sladka")[0]}\n- Mleko Pomurske mlekarne, 1 l: 1,49 € s kartico SPAR plus.`;
    expect(wrongAtT4(text).some((h) => h.includes(`${TRAJNO}: 1,49 €`))).toBe(true);
  });
});
