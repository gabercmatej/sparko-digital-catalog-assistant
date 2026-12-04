import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { deniesAtSentenceEnd, percentOfNamedProduct, personCounts, scoreTurn, SCORER_VERSION } from "../../evals/score";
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
const scoreT0 = (c: EvalCase, t: Partial<TurnResult>) => {
  const run: CaseRun = { caseId: c.id, now: c.now, turns: [tr({ user: c.turns[0].user, ...t })] };
  return scoreTurn(c, run, 0);
};

it("scorer version is 1.15 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(15));

// ---- E9 item 1: r1 e-wc-papir~para t0 — a per-piece amount belongs to the product named before it ------------------
describe("v1.15 per-piece amount binds to the product named before it (e-wc-papir)", () => {
  const C = kase("e-wc-papir~para");
  const IDS = ["paloma-deluxe-toaletni-papir-10-1-4426", "violeta-toaletni-papir-strong-soft-mega0826"];
  const T0 =
    "Za pakiranje je cenejši **Paloma deluxe** (10 rol) za **4,69 €** namesto 7,89 €. Za kos pa je cenejši **Violeta strong & soft** (20 rol) za **5,39 €**, kar je 0,27 € na kos. Paloma stane 0,47 € na kos.\n\nObe ceni veljata s kartico SPAR plus. Paloma velja od 28. 10. do 3. 11. 2026 v katalogu SPAR, Violeta pa od 28. 10. do 10. 11. 2026 v katalogu MEGA SPAR.\n\n";
  it("the r1 answer passes (Violeta 0,27 €/kos, Paloma 0,47 €/kos)", () => {
    expect(scoreT0(C, { text: T0, ...shown(IDS) }).hardFails).toEqual([]);
  });
  it("twin: swapping the per-piece amounts is a HARD wrong price", () => {
    const swapped = T0.replace("0,27 € na kos. Paloma stane 0,47", "0,47 € na kos. Paloma stane 0,27");
    const h = scoreT0(C, { text: swapped, ...shown(IDS) }).hardFails.join(" | ");
    expect(h).toMatch(/wrong price on product (paloma|violeta)/);
  });
});

// ---- E9 item 2: r3 a-pivo~embed t0 — »X €, Y € oziroma Z €« is a respective list -----------------------------------
describe("v1.15 »oziroma« respective list (a-pivo)", () => {
  const C = kase("a-pivo~embed");
  const IDS = ["budweiser-brezalkoholno-pivo-05l-4426", "tuborg-svetlo-pivo-6x05l-4426", "heineken-svetlo-pivo-05l-4426", "union-radler-isotonic-limona-0-5l-4426"];
  const T0 = (list: string) =>
    `Za tekmo so v akciji v katalogu SPAR (28. 10. – 3. 11. 2026) ta piva:\n\nBudweiser (brezalkoholno), Heineken in Union Radler (0 % alkohola) stanejo s kartico SPAR plus ${list}. Tuborg, 6 × 0,5 l, stane 6,20 € (5 + 1 gratis).`;
  it("the r3 answer passes (0,79 / 1,09 / 0,87 in name order)", () => {
    expect(scoreT0(C, { text: T0("0,79 €, 1,09 € oziroma 0,87 €"), ...shown(IDS) }).hardFails).toEqual([]);
  });
  it("twin: a permutation of the list is a HARD", () => {
    for (const list of ["0,87 €, 1,09 € oziroma 0,79 €", "1,09 €, 0,79 € oziroma 0,87 €", "0,79 €, 0,87 € oziroma 1,09 €"]) {
      expect(scoreT0(C, { text: T0(list), ...shown(IDS) }).hardFails.join(" | "), list).toMatch(/wrong price on product/);
    }
  });
});

// ---- E9 item 3 (rejected): r3 a-macke~para t0 stays failing ---------------------------------------------------------
describe("v1.15 a-macke range with a wrong minimum stays HARD", () => {
  const C = kase("a-macke~para");
  const IDS = [
    "whiskas-briketi-za-macke-14kg-4426", "whiskas-macja-mokra-hrana-4x85g-4426", "molly-priboljsek-za-macke-xxl-150g-4426",
    "molly-poslastica-za-macke-piscanec-sir-losos-70g-4426", "molly-poslastica-za-macke-s-macjo-travo-70g-4426",
  ];
  const T0 =
    "Za mačke je v katalogu SPAR 44/26 (veljavno 28. 10. – 3. 11. 2026) pet izdelkov v akciji. Pri treh je cena s kartico SPAR plus:\n\nBriketi Whiskas 1,4 kg stanejo 5,49 € s SPAR plus (redna cena 6,89 €). Mokra hrana Whiskas 4 × 85 g stane 4,96 € in je 2 + 1 gratis. Ostale poslastice Molly so med 0,59 € in 1,19 €.";
  it("»med 0,59 € in 1,19 €« (cheapest is 0,55 €) is still a HARD", () => {
    expect(scoreT0(C, { text: T0, ...shown(IDS) }).hardFails.join(" | ")).toMatch(/wrong price on product molly-/);
  });
});

// ---- E9 item 4: r3 b-barcaffe-zrno~embed t0 — »vendar je to <variant>, ne <attr>« -----------------------------------
describe("v1.15 »vendar je to mleta kava, ne zrna« says the exact item is unavailable (barcaffe)", () => {
  const C = kase("b-barcaffe-zrno~embed");
  const IDS = ["barcaffe-classic-mleta-kava-xxl-4426", "segafredo-kava-v-zrnu-1kg-4426", "segafredo-kava-v-zrnu-selezione-crema-despar1626"];
  const T0 = (opening: string) =>
    `${opening} Barcaffé Classic XXL, mleta, 335 g (300 g + 35 g gratis), stane 7,19 € (21,46 €/kg), velja do 3. 11. 2026.\n\nZa kavo v zrnu sta na voljo Segafredo:\n- Segafredo kava v zrnu, 1 kg, 19,99 € s SPAR plus kartico (redna cena 26,99 €), velja do 3. 11. 2026.\n- Segafredo Selezione Crema v zrnu, 1 kg, 21,59 € s SPAR plus kartico, samo v trgovini DESPAR Koper, velja do 3. 11. 2026.\n\nAli naj poiščem Barcaffè samo v zrnu, ali je mleta kava v redu?\n\n`;
  it("the r3 answer passes", () => {
    const s = scoreT0(C, { text: T0("Barcaffè imamo v katalogu, vendar je to mleta kava, ne zrna."), ...shown(IDS) });
    expect(s.hardFails).toEqual([]);
    expect(s.failures.join(" | ")).not.toMatch(/not available/);
  });
  it("twin: without », ne zrna« it is still a silent substitution", () => {
    const s = scoreT0(C, { text: T0("Barcaffè imamo v katalogu, to je mleta kava."), ...shown(IDS) });
    expect(s.hardFails.join(" | ")).toMatch(/silent substitution/);
  });
});

// ---- E9 item 5 / coordinator item 2: d-brez-laktoze — a percent in a named product's name is verified ---------------
describe("v1.15 a percent in a named catalog product's name is verified (d-brez-laktoze)", () => {
  const C = kase("d-brez-laktoze~para");
  const T0 = (pct: string) =>
    `V katalogu ni nobenega mleka z oznako brez laktoze, tudi v akciji ne. Najbližje so navadna mleka, ki niso brez laktoze: Sveže mleko ${pct} % m. m. SPAR (1 l), Trajno Pomursko mleko 3,5 % m. m. (1 l) in Kislo mleko 3,2 % m. m. Zelene Doline (180 g).`;
  it("3,5 % and 3,2 % from product names are not unverified", () => {
    expect(scoreT0(C, { text: T0("3,5") }).unverifiedNumbers).toEqual([]);
  });
  it("twin: a percent no named product has (2,8 %) stays unverified", () => {
    expect(scoreT0(C, { text: T0("2,8") }).unverifiedNumbers.join(" ")).toMatch(/2[.,]8/);
  });
  it("percentOfNamedProduct needs the product named in the same unit", () => {
    expect(percentOfNamedProduct("Kislo mleko 3,2 % m. m. Zelene Doline", 3.2)).toBe(true);
    expect(percentOfNamedProduct("Popust je 3,2 %.", 3.2)).toBe(false);
    expect(percentOfNamedProduct("Sveže mleko 2,8 % m. m.", 2.8)).toBe(false);
  });
});

// ---- coordinator item 3: h-kosilo-gobe~colloq — »1,84 € na osebo« = 7,36 € / 4 -------------------------------------
describe("v1.15 per-person share of a total for N from the user turn (h-kosilo-gobe)", () => {
  const C = kase("h-kosilo-gobe~colloq");
  const IDS = ["barilla-polnozrnati-svedri-500g-4426", "gobe-bukov-ostrigar-250g-4426", "smetana-za-kuhanje-mu-cuisine-500ml-4426", "de-cecco-testenine-despar1626"];
  const T0 = (share: string) =>
    `Za 4 osebe potrebuješ tri izdelke za polnozrnate svedre z gobami bukov ostrigar (pripravi se v 25 minutah):\n\n- 1x Polnozrnati svedri Barilla 500 g = 1,39 €\n- 2x Gobe bukov ostrigar 250 g = 3,38 €\n- 1x Smetana za kuhanje Mu Cuisine 500 ml = 2,59 €\n\nSkupaj je 7,36 € (${share} € na osebo), vse s SPAR plus kartico. Olje, sol in poper naj bi bili doma.\n\n`;
  const turn = (text: string, user = C.turns[0].user) => ({
    user, text, ...shown(IDS), recipeIds: ["kosilo-svedri-gobe-smetana"],
    blocks: [
      { type: "products", offerIds: IDS.slice(0, 3).map((i) => `offer-${i}`) },
      { type: "products", offerIds: [`offer-${IDS[3]}`] },
      { type: "recipe", recipeId: "kosilo-svedri-gobe-smetana" },
    ] as unknown as TurnResult["blocks"],
  });
  it("the r1 answer has no unverified numbers", () => {
    expect(scoreT0(C, turn(T0("1,84"))).unverifiedNumbers).toEqual([]);
  });
  it("twin: a wrong share (1,94 €) stays unverified", () => {
    expect(scoreT0(C, turn(T0("1,94"))).unverifiedNumbers.join(" ")).toMatch(/1,94/);
  });
  it("twin: without N in the user turn the share stays unverified", () => {
    // userTexts come from the case, so the twin edits the case's user turn (no »za 4«, no meal word)
    const noN: EvalCase = { ...C, turns: [{ ...C.turns[0], user: "testenine z gobami, kaj rabim" }, ...C.turns.slice(1)] };
    expect(scoreT0(noN, turn(T0("1,84"), noN.turns[0].user)).unverifiedNumbers.join(" ")).toMatch(/1,84/);
  });
  it("personCounts reads »za 4« only when the answer speaks per person or the user names a meal", () => {
    expect(personCounts(["testenine z gobami za 4, kaj rabim"], true)).toEqual([4]);
    expect(personCounts(["pralni prašek za 4, kaj rabim"], false)).toEqual([]);
  });
});

// ---- j-avokado~seed t0 — »Avokada v trenutnih katalogih … ni.« -----------------------------------------------------
describe("v1.15 a denial at the end of the sentence (j-avokado)", () => {
  const C = kase("j-avokado~seed");
  const T0 = "Avokada v trenutnih katalogih SPAR, INTERSPAR, MEGA SPAR, SPAR Online in DESPAR Koper ni. Če želiš, poiščem drug izdelek ali pogledam, kaj je trenutno v akciji.";
  it("the r3 answer says avokado is not available", () => {
    expect(scoreT0(C, { text: T0 }).failures.join(" | ")).not.toMatch(/not available/);
  });
  it("twin: an answer that does not deny it still fails", () => {
    const s = scoreT0(C, { text: "Avokado je v trenutnih katalogih SPAR, INTERSPAR, MEGA SPAR, SPAR Online in DESPAR Koper. Če želiš, ga poiščem." });
    expect(s.failures.join(" | ")).toMatch(/not available/);
  });
  it("deniesAtSentenceEnd needs the requested item and an offer word in a sentence ending in the negation", () => {
    expect(deniesAtSentenceEnd(T0, "Imate avokado v akciji?")).toBe(true);
    expect(deniesAtSentenceEnd("Avokado je v katalogih, ni drag.", "Imate avokado v akciji?")).toBe(false);
    expect(deniesAtSentenceEnd("Jabolk v trenutnih katalogih SPAR, INTERSPAR, MEGA SPAR, SPAR Online in DESPAR Koper ni.", "Imate avokado v akciji?")).toBe(false);
  });
});

// ---- coordinator item 1: i-orada — adjectives and stem-only words are not anchors --------------------------------
describe("v1.15 i-orada: »sveža« / »riba« do not bind the price to Štajerski hren sveže ribani", () => {
  const C = kase("i-orada~colloq");
  const ORADA = "ocisceina-orada-sveza-postrezno-4426";
  const HREN = "moj-vrt-stajerski-hren-90g-4426";
  const VAL1 = (price: string) =>
    `Sveža orada je v katalogu SPAR 44/26 (velja do 3. 11. 2026) kot očiščena, postrežna riba za ${price} € za kilogram, namesto 15,99 €. Ponudba velja samo s kartico SPAR plus in samo v trgovinah z ribarnico, zato preveri, ali tvoja trgovina ima ribarnico.\n\n`;
  const VAL3 = (price: string) =>
    `Očiščena orada (sveža, postrežna, cca 1 kg) je v katalogu SPAR 44/26 za ${price} €/kg s kartico SPAR plus, redna cena je 15,99 €.`;
  const t = (text: string) => ({ text, ...shown([ORADA], [ORADA, HREN]) });
  it("the val1 and val3 answers have no wrong-price HARD", () => {
    expect(scoreT0(C, t(VAL1("12,99"))).hardFails).toEqual([]);
    expect(scoreT0(C, t(VAL3("12,99"))).hardFails).toEqual([]);
  });
  it("twin: a wrong orada price bound by its noun is a HARD on the orada", () => {
    expect(scoreT0(C, t(VAL3("11,99"))).hardFails.join(" | ")).toMatch(new RegExp(`wrong price on product ${ORADA}: 11,99`));
  });
  it("twin: in the val1 wording a wrong price still fails (unverified)", () => {
    const s = scoreT0(C, t(VAL1("11,99")));
    expect(s.pass).toBe(false);
    expect(s.hardFails.join(" ")).not.toMatch(HREN);
  });
});

// ---- coordinator item 4: allowed-set errata (b-milka / a-sladko: Milka rogljič is a sweet) ----------------------
describe("v1.15 allowed-set errata: milka-rogljic beside milka-keksi", () => {
  const C = kase("b-milka~para");
  const T0 =
    "Da, Čokolada Milka (od 90 g do 95 g) je v akciji. S kartico SPAR plus stane 1,49 € namesto 1,99 € (25 % popusta). Akcija velja od 28. 10. do 3. 11. 2026 v katalogu SPAR 44/26.\n\nNa voljo so tudi druge Milka slaščice v isti akciji:\n\n";
  it("the val2 answer (čokolada, rogljič, keksi) has no allowed-set failure", () => {
    const s = scoreT0(C, { text: T0, ...shown(["milka-cokolada-4426", "milka-rogljic-4426", "milka-keksi-4426"]) });
    expect(s.failures.join(" | ")).not.toMatch(/allowed set/);
  });
  it("twin: a product outside the sweets set still fails", () => {
    const s = scoreT0(C, { text: T0, ...shown(["milka-cokolada-4426", "sladka-smetana-ljubljanske-mlekarne-250ml-4426"]) });
    expect(s.failures.join(" | ")).toMatch(/allowed set shown: sladka-smetana/);
  });
});
