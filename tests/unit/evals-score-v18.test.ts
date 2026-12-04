import { describe, expect, it } from "vitest";
import { saveReferent, saysSaved, scoreTurn, SCORER_VERSION } from "../../evals/score";
import { familyOf, familyScores, familyThreshold } from "../../evals/families";
import { selectCases } from "../../evals/run";
import type { CaseRun, EvalCase, TurnResult, TurnScore } from "../../evals/lib/types";
import { products } from "../../src/lib/catalog";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});

const [P0, P1, P2] = products.slice(0, 3).map((p) => p.id);
const FAKE = "fake action success: text claims a save to Moj katalog without a save action";

describe("scorer v1.8 version", () => {
  it("exports 1.8 or later", () => expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(8));
});

describe("scorer v1.8 saveReferent", () => {
  const run: CaseRun = { caseId: "c", now: "x", turns: [tr({ productIds: [P0, P1] }), tr({ productIds: [] }), tr({ productIds: [P2, P0] }), tr({})] };
  it("resolves the nearest earlier turn with products at or before `turn`", () => {
    expect(saveReferent(run, 2, 0, 3)).toBe(P2);
    expect(saveReferent(run, 1, 1, 3)).toBe(P1); // turn 1 shows nothing -> falls back to turn 0
  });
  it("never looks at the current turn or later", () => {
    expect(saveReferent(run, 5, 0, 2)).toBe(P0); // clamps to current-1 = turn 1 -> turn 0
  });
  it("null when the index or turn has no product", () => {
    expect(saveReferent(run, 0, 5, 3)).toBeNull();
    expect(saveReferent({ ...run, turns: [tr({}), tr({})] }, 0, 0, 1)).toBeNull();
  });
});

describe("scorer v1.8 saysSaved", () => {
  it("accepts done-claims", () => {
    expect(saysSaved("Mleko sem dodal v Moj katalog.")).toBe(true);
    expect(saysSaved("Shranila sem ga v Moj katalog.")).toBe(true);
    expect(saysSaved("Izdelek je dodan v Moj katalog.")).toBe(true);
    expect(saysSaved("V Moj katalog je shranjen.")).toBe(true);
    expect(saysSaved("Dodano v moj katalog!")).toBe(true);
  });
  it("rejects negated claims, offers and questions", () => {
    expect(saysSaved("Nisem ga dodal v Moj katalog, ker ni veljavne ponudbe.")).toBe(false);
    expect(saysSaved("Izdelek ni dodan v Moj katalog.")).toBe(false);
    expect(saysSaved("Ga želiš dodati v Moj katalog?")).toBe(false);
    expect(saysSaved("Lahko ga shranim v Moj katalog.")).toBe(false);
    expect(saysSaved("Tega izdelka ne morem shraniti, ker zanj ni veljavne ponudbe.")).toBe(false);
  });
});

describe("scorer v1.8 expectsSaveOf and fake-save critical", () => {
  const kase = (): EvalCase => ({
    id: "t-save", tags: ["moj_katalog", "multiturn"], now: "2026-10-30T10:00:00+01:00", spPlus: "unset",
    turns: [
      { user: "Koliko stane mleko?", check: { rubric: "x" } },
      { user: "Dodaj prvega v Moj katalog.", check: { expectsSaveOf: { turn: 0, index: 0 }, rubric: "x" } },
    ],
  });
  const runOf = (t: TurnResult): CaseRun => ({ caseId: "t-save", now: kase().now, turns: [tr({ text: "Mleko.", productIds: [P0, P1] }), t] });

  it("passes when the referent is saved", () => {
    const s = scoreTurn(kase(), runOf(tr({ text: "Dodal sem ga v Moj katalog.", actions: [{ type: "save", productId: P0 }] })), 1);
    expect(s.failures.join("|")).not.toMatch(/expected a save action/);
    expect(s.hardFails).toEqual([]);
  });
  it("fails when the wrong product is saved", () => {
    const s = scoreTurn(kase(), runOf(tr({ text: "Shranjeno.", actions: [{ type: "save", productId: P1 }] })), 1);
    expect(s.failures.join("|")).toMatch(/expected a save action for/);
    expect(s.pass).toBe(false);
  });
  it("text claim without an action is critical", () => {
    const s = scoreTurn(kase(), runOf(tr({ text: "Dodal sem ga v Moj katalog.", actions: [] })), 1);
    expect(s.hardFails).toContain(FAKE);
    expect(s.pass).toBe(false);
  });
  it("critical only fires when the runner captured actions (pre-v1.8 results)", () => {
    const s = scoreTurn(kase(), runOf(tr({ text: "Dodal sem ga v Moj katalog." })), 1);
    expect(s.hardFails).not.toContain(FAKE);
  });
  it("an honest refusal without an action fails the check but is not critical", () => {
    const s = scoreTurn(kase(), runOf(tr({ text: "Tega izdelka ne morem shraniti, ker zanj ni veljavne ponudbe.", actions: [] })), 1);
    expect(s.hardFails).not.toContain(FAKE);
    expect(s.pass).toBe(false);
  });
  it("a later mention of an earlier real save is not critical", () => {
    const c: EvalCase = { ...kase(), turns: [...kase().turns, { user: "Hvala", check: { rubric: "x" } }] };
    const run: CaseRun = { ...runOf(tr({ text: "Dodano.", actions: [{ type: "save", productId: P0 }] })) };
    run.turns.push(tr({ text: "Mleko je že dodano v Moj katalog.", actions: [] }));
    expect(scoreTurn(c, run, 2).hardFails).not.toContain(FAKE);
  });
});

describe("dev v3 family scoring", () => {
  const ts = (caseId: string, pass: boolean, crit = false): TurnScore => ({ caseId, turn: 0, pass, accuracy: null, relevance: null, factual: null, failures: [], hardFails: crit ? ["x"] : [], unverifiedNumbers: [] });
  const variants = ["seed", "para", "typo", "colloq", "embed"];
  const cs = (fam: string, split?: "main" | "validation") => variants.map((v) => ({ id: `${fam}~${v}`, split }));

  it("threshold is 4 of 5", () => {
    expect(familyThreshold(5)).toBe(4);
    expect(familyThreshold(4)).toBe(4);
    expect(familyThreshold(1)).toBe(1);
  });
  it("family of an id without explicit family is the prefix before ~", () => {
    expect(familyOf({ id: "a1-mleko~typo" })).toBe("a1-mleko");
    expect(familyOf({ id: "x", family: "fam" })).toBe("fam");
  });
  it("4/5 passes, 3/5 fails, main and validation reported apart", () => {
    const cases = [...cs("a"), ...cs("b"), ...cs("v", "validation")];
    const scores = [
      ...variants.map((v, i) => ts(`a~${v}`, i !== 0)), // 4/5
      ...variants.map((v, i) => ts(`b~${v}`, i > 1)), // 3/5
      ...variants.map((v) => ts(`v~${v}`, true, v === "typo")),
    ];
    const r = familyScores(cases, scores);
    expect(r.families.find((f) => f.family === "a")?.pass).toBe(true);
    expect(r.families.find((f) => f.family === "b")?.pass).toBe(false);
    expect(r.main.passedFamilies).toBe(1);
    expect(r.main.families).toBe(2);
    expect(r.validation.families).toBe(1);
    expect(r.validation.familyPassRate).toBe(1);
    expect(r.validation.critical).toBe(1);
    expect(r.main.critical).toBe(0);
  });
  it("a case is failed when any of its turns fails or it has no scores", () => {
    const r = familyScores(cs("a"), [ts("a~seed", true), { ...ts("a~seed", false), turn: 1 }, ts("a~para", true), ts("a~typo", true), ts("a~colloq", true)]);
    expect(r.families[0].passedCases).toBe(3);
    expect(r.families[0].pass).toBe(false);
  });
});

describe("runner --split / --family selection", () => {
  const cases = [
    { id: "a~seed", tags: ["search"], split: "main" },
    { id: "a~para", tags: ["search"] },
    { id: "b~seed", tags: ["budget"], split: "validation" },
    { id: "c~seed", tags: ["budget"], family: "c" },
  ];
  it("split filters (missing split = main)", () => {
    expect(selectCases(cases, { split: "main" }).map((c) => c.id)).toEqual(["a~seed", "a~para", "c~seed"]);
    expect(selectCases(cases, { split: "validation" }).map((c) => c.id)).toEqual(["b~seed"]);
  });
  it("family filter uses the id prefix or explicit family", () => {
    expect(selectCases(cases, { families: ["a", "c"] }).map((c) => c.id)).toEqual(["a~seed", "a~para", "c~seed"]);
  });
});
