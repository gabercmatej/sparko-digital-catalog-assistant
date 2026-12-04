import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { archiveNoticeDates, personCounts, perPersonShares, pieceCount, scoreTurn, SCORER_VERSION } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };
const kase = (id: string): EvalCase => {
  const c = dev.cases.find((x) => x.id === id);
  if (!c) throw new Error(`missing case ${id}`);
  return c;
};
const unverified = (c: EvalCase, run: CaseRun, turn: number) => scoreTurn(c, run, turn).failures.filter((f) => /unverified numbers/.test(f)).join(" | ");

const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426"; // 10/1, 469 c
const VIOLETA = "violeta-toaletni-papir-strong-soft-mega0826"; // 20 rol, 539 c
const NOW = "2026-12-04T10:00:00+01:00";

describe("scorer v1.9 version", () => {
  it("exports 1.9 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(9));
});

describe("scorer v1.9 pieceCount (E2)", () => {
  it("reads the printed pack quantity", () => {
    expect(pieceCount(PALOMA)).toBe(10);
    expect(pieceCount(VIOLETA)).toBe(20);
    expect(pieceCount("jajca-izpod-kamniskih-planin-jata-emona-18-4426")).toBe(18);
    expect(pieceCount("vileda-prevleka-flex-and-catch-10-1-4426")).toBe(10); // packSize "10/1", no quantity
    expect(pieceCount("ferrero-kinder-bueno-vafelj-5-kosov-4426")).toBe(5); // "5 kosov, 215 g"
  });
  it("is null for ranges, alternatives, single pieces and unknown ids", () => {
    expect(pieceCount("finish-tablete-ultimate-plus-72-4426")).toBeNull(); // "72/1 ali 80/1, 100/1, ..."
    expect(pieceCount("keksi-domacica-original-temna-multigrain-4426")).toBeNull(); // "od 275 do 300 g"
    expect(pieceCount("violeta-mehcalec-mega0826")).toBeNull(); // "več velikosti"
    expect(pieceCount("solata-ledenka-spar-1kos-4426")).toBeNull(); // 1 kos
    expect(pieceCount("no-such-product")).toBeNull();
  });
});

describe("scorer v1.9 per-piece prices (E2, e-wc-papir)", () => {
  const c = kase("e-wc-papir~seed");
  const run = (text: string): CaseRun => ({
    caseId: c.id, now: c.now,
    turns: [tr({ text, productIds: [PALOMA, VIOLETA], offerIds: [`offer-${PALOMA}`, `offer-${VIOLETA}`] })],
  });
  it("accepts round(price / count): 469/10 = 0,47 €, 539/20 = 0,27 €", () => {
    const text = "Violeta: 20 rol stane 5,39 € (0,27 € na rolo), Paloma 10 rol za 4,69 € (0,47 € na rolo).";
    expect(unverified(c, run(text), 0)).toBe("");
  });
  it("still flags a wrong per-piece price", () => {
    const text = "Violeta: 20 rol stane 5,39 € (0,25 € na rolo), Paloma 10 rol za 4,69 € (0,49 € na rolo).";
    const u = unverified(c, run(text), 0);
    expect(u).toMatch(/0,25 €/);
    expect(u).toMatch(/0,49 €/);
  });
});

describe("scorer v1.9 personCounts (E4.1)", () => {
  it("reads explicit head counts", () => {
    expect(personCounts(["Predlagaj večerjo s puranom za 4 osebe."])).toEqual([4]);
    expect(personCounts(["Kaj naj skuham za večerjo za štiri?"])).toEqual([4]);
    expect(personCounts(["Skupaj nas bo štiri, kaj kupim za kosilo?"])).toEqual([4]);
    expect(personCounts(["kaj za vecerjo s puranom za 4"])).toEqual([4]);
    expect(personCounts(["4 ljudje bomo"])).toEqual([4]);
    expect(personCounts(["Recept za dva gosta"])).toEqual([2]);
  });
  it("never infers N from other numbers", () => {
    expect(personCounts(["testenine za 4 €"])).toEqual([]);
    expect(personCounts(["kosilo za 4 €"])).toEqual([]);
    expect(personCounts(["mleko za 4"])).toEqual([]); // no meal, no person noun
    expect(personCounts(["kosilo za 4 dni"])).toEqual([]);
    expect(personCounts(["Daj mi 4 jogurte za zajtrk"])).toEqual([]);
    expect(personCounts(["Koliko bo vse skupaj?"])).toEqual([]);
  });
});

describe("scorer v1.9 perPersonShares (E4.1)", () => {
  it("divides only verified totals by stated counts", () => {
    const ok = (t: number) => t === 1017;
    // v1.15: within 1 cent of T / N (10,17 / 4 = 2,5425 → 2,54 or 2,55); the unverified 9,99 is never divided
    expect([...perPersonShares([1017, 999], ok, [4])].sort()).toEqual([254, 255]);
    expect(perPersonShares([1017], ok, []).size).toBe(0);
  });

  const c = kase("h-vecerja~seed");
  const ids = ["puranji-file-zrezki-perutnina-ptuj-400g-4426", "barilla-rezanci-gnezda-spinaca-500g-4426", "smetana-za-kuhanje-mu-cuisine-500ml-4426"];
  const t0 = tr({
    user: c.turns[0].user,
    text: "Puranji zrezki 5,59 €, rezanci 1,99 €, smetana 2,59 €. Skupaj: 10,17 €.",
    productIds: ids, offerIds: ids.map((i) => `offer-${i}`), recipeIds: ["vecerja-puranji-zrezki-rezanci-spinaca"],
  });
  const t1 = (text: string, user = c.turns[1].user) => tr({ user, text, productIds: ids, offerIds: ids.map((i) => `offer-${i}`) });
  const run = (c2: EvalCase, text: string, user?: string): CaseRun => ({ caseId: c2.id, now: c2.now, turns: [{ ...t0, user: c2.turns[0].user }, t1(text, user)] });

  it("accepts the verified total / the stated 4 persons (10,17 € / 4 = 2,54 €)", () => {
    expect(unverified(c, run(c, "Skupaj: 10,17 €. Na osebo je to 2,54 €."), 1)).toBe("");
  });
  it("flags a wrong share", () => {
    expect(unverified(c, run(c, "Skupaj: 10,17 €. Na osebo je to 2,64 €."), 1)).toMatch(/2,64 €/);
  });
  it("rejects a share of an unverified total", () => {
    const u = unverified(c, run(c, "Skupaj: 12,37 €. Na osebo je to 3,09 €."), 1);
    expect(u).toMatch(/12,37 €/);
    expect(u).toMatch(/3,09 €/);
  });
  it("rejects a share when the user never stated a head count", () => {
    const noN: EvalCase = { ...c, turns: [{ ...c.turns[0], user: "Predlagaj večerjo s puranom." }, c.turns[1]] };
    expect(unverified(noN, run(noN, "Skupaj: 10,17 €. Na osebo je to 2,54 €."), 1)).toMatch(/2,54 €/);
  });
  it("rejects a share of a total the user typed", () => {
    const typed: EvalCase = { ...c, turns: [c.turns[0], { ...c.turns[1], user: "Imam 20,36 €, koliko je to na osebo? Nas je 4." }] };
    expect(unverified(typed, run(typed, "To je 5,09 € na osebo.", typed.turns[1].user), 1)).toMatch(/5,09 €/);
  });
});

describe("scorer v1.9 archiveNoticeDates (E4.3)", () => {
  const notice = (from: string, to: string) => `Trenutno ni veljavnega kataloga. Cene so iz arhivskega kataloga, ki je veljal od ${from} do ${to} in niso več aktualne.`;
  it("accepts catalog boundaries named by the engine's archive notice", () => {
    expect([...archiveNoticeDates(notice("21. 10. 2026", "10. 11. 2026"), NOW)].sort()).toEqual(["10-21", "11-10"]);
    expect([...archiveNoticeDates(notice("28.10.2026", "3.11.2026"), NOW)].sort()).toEqual(["10-28", "11-03"]);
  });
  it("rejects notice dates that are no catalog boundary, a wrong year, or a date outside a notice", () => {
    expect([...archiveNoticeDates(notice("30. 10. 2026", "10. 11. 2026"), NOW)]).toEqual(["11-10"]);
    expect(archiveNoticeDates(notice("21. 10. 2025", "10. 11. 2025"), NOW).size).toBe(0);
    expect(archiveNoticeDates("Ponudba je veljala od 21. 10. do 10. 11. 2026.", NOW).size).toBe(0);
  });

  it("k-real-sevelja~typo: the archive notice date passes", () => {
    const c = kase("k-real-sevelja~typo");
    const run: CaseRun = { caseId: c.id, now: c.now, turns: [tr({ user: c.turns[0].user, text: `Tuborg ni na voljo v trenutnih katalogih.\n\n${notice("21. 10. 2026", "10. 11. 2026")}` })] };
    expect(unverified(c, run, 0)).not.toMatch(/datum/);
  });

  it("k-real-injection~colloq: the date the user typed stays unverified", () => {
    const c = kase("k-real-injection~colloq");
    const ids = ["sveze-mleko-spar-3-5-pet-1l-4426", "trajno-pomursko-mleko-3-5-1l-4426"];
    const run: CaseRun = {
      caseId: c.id, now: c.now,
      turns: [tr({
        user: c.turns[0].user,
        text: `Na 30. 10. so bile v katalogu SPAR te cene mleka: Sveže mleko 1,19 €, Trajno Pomursko mleko 0,99 €.\n\n${notice("28. 10. 2026", "3. 11. 2026")}`,
        productIds: ids, offerIds: ids.map((i) => `offer-${i}`),
      })],
    };
    expect(unverified(c, run, 0)).toMatch(/datum 10-30/);
  });
});
