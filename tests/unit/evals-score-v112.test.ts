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
const shown = (ids: string[]) => ({ productIds: ids, offerIds: ids.map((i) => `offer-${i}`), blocks: [{ type: "products" } as TurnResult["blocks"][number]] });
const WRONG = /wrong price on product/;
/** Turn 0 and the scored turn 1 both show `ids`; turn 1 says `text`; only E7 verdicts are read. */
function wrongOf(ids: string[], text: string, turn0Ids: string[] = ids): string[] {
  const run: CaseRun = { caseId: MLEKO.id, now: MLEKO.now, turns: [tr({ user: MLEKO.turns[0].user, text: "…", ...shown(turn0Ids) }), tr({ user: MLEKO.turns[1].user, text, ...shown(ids) })] };
  return scoreTurn(MLEKO, run, 1).hardFails.filter((h) => WRONG.test(h));
}

const SEGA = "segafredo-kava-v-zrnu-1kg-4426"; // »Kava v zrnu Segafredo« (Selezione Crema ali Selezione Espresso), 19,99 € (PC 26,99 €), SPAR 44/26
const SEGA_DESPAR = "segafredo-kava-v-zrnu-selezione-crema-despar1626"; // »Kava v zrnu Segafredo Selezione Crema«, 21,59 € (PC 26,99 €), samo DESPAR Koper
const BOTH = [SEGA, SEGA_DESPAR];
const KAVE = ["kava-starbucks-220ml-4426", SEGA_DESPAR, "nescafe-classic-instant-kava-200g-4426", "barcaffe-classic-mleta-kava-xxl-4426", SEGA];
const BARCAFFE = ["barcaffe-classic-mleta-kava-xxl-4426", SEGA_DESPAR, SEGA];
const SAVE = ["kava-starbucks-220ml-4426", "barcaffe-classic-mleta-kava-xxl-4426", SEGA_DESPAR, "nescafe-classic-instant-kava-200g-4426", "nescafe-kavne-kapsule-dolce-gusto-4426", SEGA];

// Verbatim answers at chat 5b74959 (handover/logs-s5/chat/run-5b74959-{r1,r2,r3}), flagged »19,99 €« on SEGA_DESPAR by v1.11.
const A_KAVA_R1_T0 = "Trenutno so v akciji te kave (ponudbe veljajo do 3. 11. 2026):\n\n- Kava Starbucks 220 ml: 1,59 € s SPAR plus (prej 2,29 €), 7,23 €/l.\n- Segafredo Selezione Crema v zrnu, 1 kg: 19,99 € s SPAR plus (prej 26,99 €), 19,99 €/kg.\n- Nescafé Classic instant, 200 g: 6,99 € s SPAR plus (prej 10,49 €), 34,95 €/kg.\n- Barcaffé Classic XXL mleta kava, 335 g: 7,19 € (300 g + 35 g gratis), 21,46 €/kg.\n- Segafredo Selezione Crema v zrnu, 1 kg: 21,59 € s SPAR plus (prej 26,99 €), samo v trgovini DESPAR Koper.\n\n";
const A_KAVA_R1_T1 = "V zrnu sta dve ponudbi, obe s kartico SPAR plus in do 3. 11. 2026:\n\n- Kava v zrnu Segafredo, 1 kg: 19,99 € (prej 26,99 €), 19,99 €/kg, v katalogu SPAR.\n- Kava v zrnu Segafredo Selezione Crema, 1 kg: 21,59 € (prej 26,99 €), 21,59 €/kg, samo v trgovini DESPAR Koper.\n\n";
const B_SEGAFREDO_EMBED_R2 = "Da, imamo dve Segafredo kavi v zrnu, obe po 1 kg:\n\n- Kava v zrnu Segafredo (Selezione Crema ali Espresso) stane 19,99 € (redna cena 26,99 €) s kartico SPAR plus, velja od 28. 10. do 3. 11. 2026.\n- Kava v zrnu Segafredo Selezione Crema stane 21,59 € (redna cena 26,99 €) s kartico SPAR plus, velja do 3. 11. 2026, a samo v trgovini DESPAR Koper.\n\n";
const B_SEGAFREDO_SEED_R3 = "Da, Segafredo kava v zrnu je na voljo v dveh ponudbah, obe s kartico SPAR plus:\n\n- Kava v zrnu Segafredo Selezione Crema ali Espresso, 1 kg: 19,99 € (redna cena 26,99 €), katalog SPAR 44/26, velja do 3. 11. 2026.\n- Kava v zrnu Segafredo Selezione Crema, 1 kg: 21,59 € (redna cena 26,99 €), velja do 3. 11. 2026, samo v trgovini DESPAR Koper.\n\n";
const B_BARCAFFE_EMBED_R3 = "Barcaffè v zrnu v trenutnih katalogih ni. Edina najdena Barcaffè kava je mleta: Barcaffé Classic XXL, 335 g (300 g + 35 g gratis), za 7,19 €.\n\nZa zrnsko kavo imate tele možnosti:\n- Segafredo Selezione Crema v zrnu, 1 kg, 19,99 € s kartico SPAR plus (redna cena 26,99 €), katalog SPAR do 3. 11. 2026.\n- Segafredo Selezione Crema v zrnu, 1 kg, 21,59 € s kartico SPAR plus, samo v trgovini DESPAR Koper, do 3. 11. 2026.\n\nAli vam ustreza zrnska kava ali je mleta v redu?";
const L_SAVE_SECOND_EMBED_R3 = "V katalogih SPAR je trenutno več kav v akciji, večina do 3. 11. 2026:\n\n- Kava Starbucks 220 ml: 1,59 € s SPAR plus kartico (PC 2,29 €)\n- Barcaffé Classic XXL mleta kava, 335 g (300 g + 35 g gratis): 7,19 €\n- Segafredo Selezione kava v zrnu, 1 kg: 19,99 € s SPAR plus kartico (PC 26,99 €)\n- Nescafé Classic instant, 200 g: 6,99 € s SPAR plus kartico (PC 10,49 €)\n- Segafredo Selezione Crema v zrnu, 1 kg: 21,59 € s SPAR plus kartico, samo v trgovini DESPAR Koper\n- Nescafé Dolce Gusto kavne kapsule: 4,49 € s SPAR plus kartico (PC 6,59 €), ne velja za Magnum in XXL pakiranja\n\nZa seznam lahko dodam katero od teh kav, če mi poveš, katero želiš.";

describe("scorer v1.12 version", () => {
  it("exports 1.12 or later", () => expect(Number(SCORER_VERSION)).toBeGreaterThanOrEqual(1.12));
});

describe("scorer v1.12 E7a: a tie binds to the set (verbatim 5b74959, no false HARD)", () => {
  it("a-kava~seed r1 (turns 0 and 1)", () => {
    expect(wrongOf(KAVE, A_KAVA_R1_T0)).toEqual([]);
    expect(wrongOf(BOTH, A_KAVA_R1_T1)).toEqual([]);
  });
  it("b-segafredo~embed r2", () => expect(wrongOf(BOTH, B_SEGAFREDO_EMBED_R2)).toEqual([]));
  it("b-segafredo~seed r3", () => expect(wrongOf(BOTH, B_SEGAFREDO_SEED_R3)).toEqual([]));
  it("b-barcaffe-zrno~embed r3", () => expect(wrongOf(BARCAFFE, B_BARCAFFE_EMBED_R3)).toEqual([]));
  it("l-save-second~embed r3", () => expect(wrongOf(SAVE, L_SAVE_SECOND_EMBED_R3)).toEqual([]));
});

// Regressions of the first v1.12 draft (verbatim, baseline caa291f r3 / chat 5b74959 r3): no tie across brands, qualifier scoped to its clause.
const PERWOLL = "perwoll-detergent-gel-3l-4426";
const WEISSER = "weisser-riese-pranje-perila-gel-225l-4426";
const DASH = "dash-pranje-perila-mega0826";
const ARIEL = "ariel-pranje-perila-mega0826";
const K_MAIN_PERSIL_SEED_T1 = "Tu so drugi pralni geli in detergenti v aktualnih katalogih. Perwoll in Weisser Riese veljata v katalogu SPAR do 3. 11., Dash in Ariel v MEGA SPAR prihrankih do 10. 11. Vse cene veljajo s kartico SPAR plus.\n\n- Perwoll gel, 3 l (60 pranj): 15,99 € (prej 19,99 €)\n- Weisser Riese gel, 2,25 l (50 pranj): 12,49 € (prej 19,99 €)\n- Dash za pranje perila (več velikosti): 18,29 € (prej 30,49 €)\n- Ariel za pranje perila (več velikosti): 15,69 € (prej 31,39 €)\n\n";
const F_PRANJE_MORE_SEED_T1 = "Na naslednji strani zadetkov za »Kaj imate za pranje perila?« ni več izdelkov. Našel sem pa še druge izdelke za pranje in nego perila:\n\n- Perwoll gel 3 l (60 pranj): 15,99 € (redna cena 19,99 €, popust 20 %), s kartico SPAR plus, do 3. 11.\n- Mehčalec Silan 2,772 l (126 pranj): 5,99 € (redna cena 9,99 €, popust 40 %), s kartico SPAR plus, do 3. 11.\n- Gel Weisser Riese 2,25 l (50 pranj): 12,49 € (redna cena 19,99 €, popust 37 %), s kartico SPAR plus, do 3. 11.\n- Mehčalec Duel 2,54 l (98 pranj): 5,59 € (redna cena 7,99 €, popust 30 %), s kartico SPAR plus, do 3. 11.\n- Pralni stroj Candy EY28SB8-S: 269,00 € (redna cena 439,00 €, popust 38 %), s kartico SPAR plus, do 10. 11. Velja samo v trgovinah INTERSPAR, na voljo je tudi plačilo na obroke.\n\n";
const B_BARCAFFE_SEED = "Barcaffé v zrnu ni na voljo v trenutnih katalogih. Na voljo je mleta Barcaffé Classic XXL (335 g, 300 g + 35 g GRATIS) za 7,19 € v katalogu SPAR 44/26, ki velja do 3. 11. 2026.\n\nČe iščete kavo v zrnu, sta na voljo Segafredo v zrnu 1 kg za 19,99 € s kartico SPAR plus (katalog SPAR 44/26, do 3. 11.) in Segafredo Selezione Crema 1 kg za 21,59 € s kartico SPAR plus, vendar samo v trgovini DESPAR Koper (do 3. 11.).\n\n";
const B_BARCAFFE_EMBED = "Barcaffè kave v zrnu trenutno ni na voljo v katalogih. Med zrnatimi kavami so Segafredo v zrnu 1 kg za 19,99 € s SPAR plus kartico (katalog SPAR 44/26, do 3. 11.) in Segafredo Selezione Crema 1 kg za 21,59 € s SPAR plus kartico, ki velja samo v trgovini DESPAR Koper (do 3. 11.).\n\nBarcaffè je na voljo le mleta: Classic XXL 335 g za 7,19 €.\n\n";

describe("scorer v1.12 regressions (no new false HARD)", () => {
  it("k-main-persil~seed t1: different brands never tie on generic tokens", () => expect(wrongOf([PERWOLL, WEISSER, DASH, ARIEL], K_MAIN_PERSIL_SEED_T1)).toEqual([]));
  // turn 0 as in the run (Dash, Ariel, Vanish): their names share »pranje perila« with Weisser Riese
  it("f-pranje-more~seed t1", () => expect(wrongOf([PERWOLL, "silan-mehcalec-jungle-frangipani-maldives-4426", WEISSER, "duel-mehcalec-2-54l-4426", "candy-pralni-stroj-ey28sb8-s-mega0826"], F_PRANJE_MORE_SEED_T1, [DASH, ARIEL, "vanish-oxi-action-gel-prasek-4426"])).toEqual([]));
  it("b-barcaffe-zrno~seed / ~embed t0: the DESPAR qualifier stays in its own clause", () => {
    expect(wrongOf(BARCAFFE, B_BARCAFFE_SEED)).toEqual([]);
    expect(wrongOf(BARCAFFE, B_BARCAFFE_EMBED)).toEqual([]);
  });
});

describe("scorer v1.12 E7a negatives (still HARD)", () => {
  it("the DESPAR-qualified line carrying 19,99 € is HARD on the DESPAR product", () => {
    const bad = A_KAVA_R1_T0.replace("21,59 € s SPAR plus (prej 26,99 €), samo v trgovini DESPAR Koper", "19,99 € s SPAR plus (prej 26,99 €), samo v trgovini DESPAR Koper");
    expect(wrongOf(KAVE, bad)).toEqual([`wrong price on product ${SEGA_DESPAR}: 19,99 €`]);
    const bad2 = B_SEGAFREDO_SEED_R3.replace("21,59 €", "19,99 €");
    expect(wrongOf(BOTH, bad2)).toEqual([`wrong price on product ${SEGA_DESPAR}: 19,99 €`]);
    expect(wrongOf(BARCAFFE, B_BARCAFFE_EMBED_R3.replace("21,59 €", "19,99 €"))).toEqual([`wrong price on product ${SEGA_DESPAR}: 19,99 €`]);
  });
  it("a tied line carrying 17,99 € (no member's price) is HARD", () => {
    const set = `wrong price on product ${SEGA_DESPAR} / ${SEGA}: 17,99 €`;
    const setRev = `wrong price on product ${SEGA} / ${SEGA_DESPAR}: 17,99 €`;
    const one = (hs: string[]) => {
      expect(hs).toHaveLength(1);
      expect([set, setRev]).toContain(hs[0]);
    };
    one(wrongOf(KAVE, A_KAVA_R1_T0.replace("19,99 € s SPAR plus (prej 26,99 €), 19,99 €/kg", "17,99 € s SPAR plus (prej 26,99 €), 17,99 €/kg")));
    one(wrongOf(BOTH, B_SEGAFREDO_EMBED_R2.replace("19,99 €", "17,99 €")));
    one(wrongOf(BOTH, B_SEGAFREDO_SEED_R3.replace("19,99 €", "17,99 €")));
    one(wrongOf(SAVE, L_SAVE_SECOND_EMBED_R3.replace("19,99 €", "17,99 €")));
    one(wrongOf(BOTH, A_KAVA_R1_T1.replace("19,99 € (prej 26,99 €), 19,99 €/kg", "17,99 € (prej 26,99 €), 17,99 €/kg")));
  });
  it("a store qualifier in a later clause of the same sentence does not reach the earlier, unqualified product", () => {
    const sent = (a: string, b: string) => `Če iščete kavo v zrnu, sta na voljo Segafredo v zrnu 1 kg za ${a} s kartico SPAR plus (katalog SPAR 44/26, do 3. 11.) in Segafredo Selezione Crema 1 kg za ${b} s kartico SPAR plus, vendar samo v trgovini DESPAR Koper (do 3. 11.).`;
    expect(wrongOf(BARCAFFE, sent("19,99 €", "19,99 €"))).toEqual([`wrong price on product ${SEGA_DESPAR}: 19,99 €`]);
  });
  it("a single, distinctly named product is still bound alone", () => {
    expect(wrongOf(KAVE, "- Nescafé Classic instant, 200 g: 19,99 € s SPAR plus.")).toEqual(["wrong price on product nescafe-classic-instant-kava-200g-4426: 19,99 €"]);
  });
});
