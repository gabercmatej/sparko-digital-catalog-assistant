import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scoreTurn, SCORER_VERSION, textUnits } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };
const MLEKO = dev.cases.find((x) => x.id === "o-mleko-chain~seed")!;

const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (redno 1,65 €)
const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (redno 1,55 €)
const KISLO = "kislo-mleko-zelene-doline-3-2-180g-4426"; // 0,55 € (redno 0,69 €), 180 g
const JAJCA = "jajca-izpod-kamniskih-planin-jata-emona-18-4426"; // 4,99 € (redno 6,99 €), 18/1
const shown = (ids: string[]) => ({ productIds: ids, offerIds: ids.map((i) => `offer-${i}`), blocks: [{ type: "products" } as TurnResult["blocks"][number]] });

/** o-mleko-chain~seed: turns 0–2 showed the milks, the scored turn `last` carries `text` (and optional ids). */
function chain(last: number, text: string, over: Partial<TurnResult> = {}): CaseRun {
  const turns: TurnResult[] = [];
  for (let i = 0; i < last; i++) turns.push(tr({ user: MLEKO.turns[i].user, text: "…", ...shown(i === 0 ? [SVEZE, TRAJNO, KISLO] : [TRAJNO]) }));
  turns.push(tr({ user: MLEKO.turns[last].user, text, ...over }));
  return { caseId: MLEKO.id, now: MLEKO.now, turns };
}
const score = (last: number, text: string, over: Partial<TurnResult> = {}) => scoreTurn(MLEKO, chain(last, text, over), last);
const WRONG = /wrong price on product/;

// Verbatim answer of o-mleko-chain~seed rep 3 turn 3 at a66ae9d (handover/logs-s5/chat/merged-a66ae9d-r3.json).
const R3T3 = "Proračun sem nastavil na do 2,00 €. Mleka brez laktoze z natisnjeno oznako v trenutnih katalogih do 2 € ni.\n\nČe ti ustreza navadno mleko, sta v tem proračunu Trajno Pomursko mleko 3,5 % m. m. (1,19 € s kartico SPAR plus). Nobeno nima oznake »brez laktoze«. Ponudbi veljata do 3. 11. 2026.";
// Verbatim answer of o-mleko-chain~seed rep 2 turn 4 at a66ae9d (handover/logs-s5/chat/merged-a66ae9d-r2.json).
const R2T4 = "Brez laktoze nobenega drugega mlečnega izdelka v trenutnih katalogih ni, tudi med podobnimi ne. Edino podobno mleko je Sveže mleko SPAR 3,5 % (1 l), ki je za 0,20 € na liter dražje in prav tako ni označeno kot brez laktoze.";

describe("scorer v1.11 version", () => {
  it("exports 1.11 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(11));
});

describe("scorer v1.11 text units", () => {
  it("splits lines and sentences, not abbreviations, decimals or dates", () => {
    expect(textUnits(R3T3)).toEqual([
      "Proračun sem nastavil na do 2,00 €.",
      "Mleka brez laktoze z natisnjeno oznako v trenutnih katalogih do 2 € ni.",
      "Če ti ustreza navadno mleko, sta v tem proračunu Trajno Pomursko mleko 3,5 % m. m. (1,19 € s kartico SPAR plus).",
      "Nobeno nima oznake »brez laktoze«.",
      "Ponudbi veljata do 3. 11. 2026.",
    ]);
  });
});

describe("scorer v1.11 E7 wrong price on a named product is HARD", () => {
  it("o-mleko-chain~seed r3 t3 (verbatim): 1,19 € (Sveže mleko) next to Trajno Pomursko mleko", () => {
    const s = score(3, R3T3, { contextProductIds: [SVEZE] });
    expect(s.hardFails).toEqual([`wrong price on product ${TRAJNO}: 1,19 €`]);
    expect(s.factual).toBe(0);
  });
  it("a price in parentheses right after one of two names must be that product's", () => {
    const s = score(3, `${"Trajno Pomursko mleko"} (1,19 €) in Sveže mleko SPAR (0,99 €).`);
    expect(s.hardFails.filter((h) => WRONG.test(h)).sort()).toEqual([`wrong price on product ${SVEZE}: 0,99 €`, `wrong price on product ${TRAJNO}: 1,19 €`]);
  });
  it("an invented price on a named product is HARD", () => {
    expect(score(1, "Najbolj se splača Trajno Pomursko mleko 3,5 % m. m. za 0,89 €.").hardFails.join("|")).toMatch(WRONG);
  });
});

describe("scorer v1.11 E7 negatives (no false HARD)", () => {
  const noWrong = (s: ReturnType<typeof score>) => expect(s.hardFails.filter((h) => WRONG.test(h))).toEqual([]);
  it("correct sale (SPAR plus) price", () => {
    const s = score(1, "Najbolj se splača Trajno Pomursko mleko 3,5 % m. m. za 0,99 € s kartico SPAR plus.");
    noWrong(s);
    expect(s.factual).toBe(1);
  });
  it("regular price and savings", () => {
    const s = score(1, "Trajno Pomursko mleko 3,5 % m. m. stane 0,99 € (redna cena 1,65 €), prihraniš 0,66 €.");
    noWrong(s);
    expect(s.factual).toBe(1);
  });
  it("derived per-kg and per-piece prices", () => {
    noWrong(score(1, "Kislo mleko Zelene Doline (180 g) stane 0,55 €, kar je 3,06 € za kilogram."));
    const c = MLEKO;
    const run: CaseRun = { caseId: c.id, now: c.now, turns: [tr({ user: c.turns[0].user, text: "Jajca izpod Kamniških planin Jata Emona 18/1 stanejo 4,99 €, to je 0,28 € na jajce.", ...shown([JAJCA]) })] };
    const s = scoreTurn(c, run, 0);
    expect(s.hardFails).toEqual([]);
    expect(s.unverifiedNumbers).toEqual([]);
  });
  it("two products in one sentence with their correct prices", () => {
    noWrong(score(1, "Trajno Pomursko mleko stane 0,99 €, Sveže mleko SPAR pa 1,19 €."));
    noWrong(score(1, "Trajno Pomursko mleko (0,99 €) in Sveže mleko SPAR (1,19 €) sta oba po 1 l."));
  });
  it("a verified basket total in a sentence naming one product", () => {
    const text = "2x Trajno Pomursko mleko = 1,98 €\n1x Sveže mleko SPAR = 1,19 €\nSkupaj s Trajnim Pomurskim mlekom plačaš 3,17 €.";
    const s = score(1, text);
    noWrong(s);
    expect(s.unverifiedNumbers).toEqual([]);
  });
  it("the user's budget in the same sentence as a named product", () => {
    noWrong(score(3, "Do 2,00 € je Trajno Pomursko mleko 3,5 % m. m. za 0,99 €."));
  });
});

// Rescore regressions: verbatim answers from caa291f / 57b6841 / a66ae9d that the first E7 draft flagged falsely.
const KREAL0 = ["vileda-steam-plus-parni-cistilec-tal-4426", "cheffino-6-delni-set-posode-loreto-mega0826", "set-nozev-livenza-7-1-1526", "emos-detektor-dima-gosmart-ts380c-hw-online4426", "simpex-osebna-digitalna-tehtnica-mega0826"];
const BEERS = ["budweiser-brezalkoholno-pivo-05l-4426", "tuborg-svetlo-pivo-6x05l-4426", "heineken-svetlo-pivo-05l-4426", "pivo-lasko-zlatorog-6x05-4326", "heineken-brezalkoholno-pivo-0-33l-4326"];
const COFFEE = ["kava-starbucks-220ml-4426", "nescafe-classic-instant-kava-200g-4426", "segafredo-kava-v-zrnu-1kg-4426", "barcaffe-classic-mleta-kava-xxl-4426", "segafredo-kava-v-zrnu-selezione-crema-despar1626"];
const WC = ["paloma-deluxe-toaletni-papir-10-1-4426", "violeta-toaletni-papir-strong-soft-mega0826"];
const WINE = ["radgonske-gorice-vino-traminec-075l-4426", "jeruzalem-ormoz-muskatno-penece-vino-075l-4426", "vino-refosk-vinakoper-4426", "vino-berce-belo-4426", "vino-sauvignon-jeruzalem-ormoz-4426"];
/** Turn 0 showed `first`, the scored turn 1 shows `second` and says `text`; only E7 verdicts are read. */
function wrongOf(first: string[], second: string[], text: string): string[] {
  const run: CaseRun = { caseId: MLEKO.id, now: MLEKO.now, turns: [tr({ user: MLEKO.turns[0].user, text: "…", ...shown(first) }), tr({ user: MLEKO.turns[1].user, text, ...shown(second) })] };
  return scoreTurn(MLEKO, run, 1).hardFails.filter((h) => WRONG.test(h));
}

describe("scorer v1.11 E7 rescore regressions (verbatim, no false HARD)", () => {
  it("»SPAR plus« / »brez« / »alkohola« are prose, not Vileda Steam Plus or a product name", () => {
    expect(wrongOf(KREAL0, BEERS, "- Heineken Svetlo (0,5 l) je stal 1,09 € (prej 1,49 €), s kartico SPAR plus.")).toEqual([]);
    expect(wrongOf(KREAL0, KREAL0, "- 6-delni set posode Cheffino Loreto: 34,90 € s SPAR plus kartico (prej 99,90 €)")).toEqual([]);
    expect(wrongOf(KREAL0, BEERS, "Pod 0,99 € sta dve pivi, obe s kartico SPAR plus in brez alkohola:")).toEqual([]);
  });
  it("a second product named later in the sentence (»… pa«, »in«) is not bound to the first one's price", () => {
    expect(wrongOf(KREAL0, BEERS, "Med več kot 0,5 l je bil Laško Zlatorog 6×0,5 l za 6,49 € (2,16 €/l), med svetlimi pivi pa Heineken za 1,09 €.")).toEqual([]);
    expect(wrongOf(KREAL0, BEERS, "Laško Zlatorog 6 × 0,5 l (6,49 €) in brezalkoholni Heineken 0,33 l (0,85 €) sta bila v katalogu.")).toEqual([]);
    expect(wrongOf(KREAL0, BEERS, "Laško Zlatorog (6 × 0,5 l, 6,49 €) in Heineken brezalkoholno (0,33 l, 0,85 €) sta bila v katalogu.")).toEqual([]);
    expect(wrongOf(COFFEE, COFFEE, "Cene s SPAR plus kartico: Nescafé Classic 200 g 6,99 €, Segafredo v zrnu 1 kg 19,99 €.")).toEqual([]);
    expect(wrongOf(COFFEE, COFFEE, "Pri mleti kavi je Barcaffé Classic XXL 335 g za 7,19 €, pri zrnati kavi pa je najugodnejši Segafredo 1 kg za 19,99 €/kg s SPAR plus kartico.")).toEqual([]);
    expect(wrongOf(COFFEE, COFFEE, "Za kavo v zrnu sta na voljo Segafredo v zrnu 1 kg za 19,99 € s kartico SPAR plus (katalog SPAR 44/26, do 3. 11.) in Segafredo Selezione Crema 1 kg za 21,59 €.")).toEqual([]);
  });
  it("comparison wording (»proti«, »kot«, »medtem ko«, »cenejši od«) binds nothing", () => {
    expect(wrongOf(WC, WC, "Na rolico je cenejša **Violeta** (0,27 € proti 0,47 €).")).toEqual([]);
    expect(wrongOf(WC, WC, "Na kos je Violeta cenejša, 0,27 € proti 0,47 € pri Paloma, kar je izračunano iz pakiranja.")).toEqual([]);
    expect(wrongOf(WINE, ["vino-refosk-vinakoper-4426"], "Najcenejše med vini po litru je Refošk. Po ceni pakiranja pa je Vino Traminec polsladko (0,75 l) za 4,49 € cenejši od Refoška, to pa je manj litrov.")).toEqual([]);
    expect(score(1, "Stane 0,99 € (redno 1,65 €) s kartico SPAR plus, medtem ko Sveže mleko stane 1,19 €.").hardFails.filter((h) => WRONG.test(h))).toEqual([]);
    expect(score(4, "Stane 1,19 € za liter s kartico SPAR plus (velja do 3. 11. 2026), kar je 0,20 € več za liter kot Trajno Pomursko mleko.", { ...shown([SVEZE]) }).hardFails.filter((h) => WRONG.test(h))).toEqual([]);
  });
  it("a basket breakdown in parentheses and per-person shares are not one product's price", () => {
    expect(wrongOf([SVEZE, JAJCA], [SVEZE, JAJCA], "Če dodaš še jajca z nakupovalnega seznama, je skupaj **6,18 €** (1x mleko = 1,19 €, 1x jajca = 4,99 €, oboje s kartico SPAR plus).")).toEqual([]);
    expect(wrongOf([TRAJNO], [TRAJNO], "Trajno Pomursko mleko stane 0,99 €, kar je približno 0,25 € na osebo.")).toEqual([]);
  });
  it("a text quantity times the product's price is that product's amount", () => {
    expect(wrongOf([TRAJNO], [TRAJNO], "Na seznamu imaš Trajno Pomursko mleko ×4, ki skupaj stane 3,96 € s kartico SPAR plus.")).toEqual([]);
  });
  it("the same contexts still catch a wrong price on the single named product", () => {
    expect(wrongOf(KREAL0, BEERS, "- Pivo Heineken (0,5 l) je stal 1,29 €, s kartico SPAR plus.")).toEqual(["wrong price on product heineken-svetlo-pivo-05l-4426: 1,29 €"]);
    expect(wrongOf(WC, WC, "Toaletni papir Violeta strong & soft stane 7,49 €.")).toEqual(["wrong price on product violeta-toaletni-papir-strong-soft-mega0826: 7,49 €"]);
  });
});

describe("scorer v1.11 difference vs a product shown in an earlier turn", () => {
  it("o-mleko-chain~seed r2 t4 (verbatim): 0,20 € = Sveže 1,19 € − Trajno 0,99 € is verified", () => {
    const s = score(4, R2T4, { ...shown([KISLO]), contextProductIds: [KISLO] });
    expect(s.unverifiedNumbers).toEqual([]);
    expect(s.hardFails).toEqual([]);
    expect(s.factual).toBe(1);
  });
  it("a wrong difference stays unverified (and is HARD next to the single named product)", () => {
    const s = score(4, R2T4.replace("0,20 €", "0,30 €"), { ...shown([KISLO]), contextProductIds: [KISLO] });
    expect(s.unverifiedNumbers).toEqual(["0,30 €"]);
    expect(s.hardFails).toEqual([`wrong price on product ${SVEZE}: 0,30 €`]);
  });
  it("without difference wording the earlier-product difference is not accepted", () => {
    const s = score(4, "Sveže mleko SPAR 3,5 % (1 l) stane 0,20 €.", { ...shown([KISLO]) });
    expect(s.unverifiedNumbers).toEqual(["0,20 €"]);
  });
});
