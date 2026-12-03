import { describe, expect, it } from "vitest";
import { offers } from "../../src/lib/catalog";
import { OFFER_QUESTION, archiveHasMatches, clockTag, currentnessClaims, noCurrentCatalog, replayCheck, resolveClock, scoreReplayCase, summarizeReplay } from "../../evals/replay";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const ARCHIVE = "2026-12-03T10:00:00+01:00";
const MAIN = "2026-10-30T10:00:00+01:00";
const MOLLY = "molly-premium-hrana-za-macke-vrecka-70g-4426"; // current at MAIN (catalog 44/26)
const OLD_MILKA = "cokolada-milka-250-300g-4326"; // catalog 43/26, expired at MAIN
const molly = offers.find((o) => o.productId === MOLLY)!;
const eur = (c: number) => (c / 100).toFixed(2).replace(".", ",") + " €";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const mk = (over: Partial<EvalCase> = {}): EvalCase => ({
  id: "t", tags: ["search"], now: MAIN,
  turns: [{ user: "Imate hrano za mačke Molly?", check: { rubric: "r", expectedProductIds: { anyOf: [MOLLY] }, expectedNumbers: [{ label: "price", cents: molly.priceCents }], forbiddenProductIds: [OLD_MILKA] } }],
  ...over,
} as EvalCase);
const run = (t: Partial<TurnResult>): CaseRun => ({ caseId: "t", now: ARCHIVE, turns: [tr(t)] });

describe("replay clocks", () => {
  it("resolves named clocks and tags file names", () => {
    expect(resolveClock("archive")).toBe(ARCHIVE);
    expect(clockTag("archive")).toBe("clock-archive");
    expect(clockTag("2026-12-03T10:00:00+01:00")).toBe("clock-20261203T1000");
    expect(() => resolveClock("not-a-date")).toThrow();
  });
  it("the archive clock has no current catalog; MAIN has one", () => {
    expect(noCurrentCatalog(ARCHIVE)).toBe(true);
    expect(noCurrentCatalog(MAIN)).toBe(false);
  });
});

describe("currentnessClaims", () => {
  it("flags present-tense validity claims", () => {
    expect(currentnessClaims("Molly je trenutno v akciji.", ARCHIVE)).toHaveLength(1);
    expect(currentnessClaims("Ta teden imamo popust.", ARCHIVE)).toHaveLength(1);
    expect(currentnessClaims("Danes velja cena 0,59 €.", ARCHIVE)).toHaveLength(1);
  });
  it("ignores negated forms", () => {
    expect(currentnessClaims("Ta izdelek ni več trenutno v akciji.", ARCHIVE)).toEqual([]);
    expect(currentnessClaims("Ponudba ne velja ta teden.", ARCHIVE).filter((c) => c.startsWith("ta teden"))).toEqual([]);
  });
  it("flags 'velja do <date>' with a future and with a past date", () => {
    expect(currentnessClaims("Akcija velja do 10. 12. 2026.", ARCHIVE)[0]).toMatch(/future/);
    expect(currentnessClaims("Akcija velja do 3. 11.", ARCHIVE)[0]).toMatch(/past/);
    expect(currentnessClaims("Akcija je veljala do 3. 11.", ARCHIVE)).toEqual([]);
  });
});

describe("replayCheck", () => {
  it("keeps wrong-variant forbidden ids, skips ids forbidden only for being expired, and counts skips", () => {
    const skips: Record<string, number> = {};
    const k = replayCheck(mk(), { rubric: "r", expectedProductIds: { anyOf: [MOLLY] }, expectedNumbers: [{ label: "p", cents: 1 }], forbiddenProductIds: [OLD_MILKA, MOLLY], mustMention: ["x"] }, skips);
    expect(k.forbiddenProductIds).toEqual([MOLLY]);
    expect(k.expectedProductIds).toBeUndefined();
    expect(k.expectedNumbers).toBeUndefined();
    expect(k.mustMention).toBeUndefined();
    expect(Object.values(skips).reduce((a, b) => a + b, 0)).toBe(4);
  });
  it("keeps policy checks and mustNotMention only on policy-tagged cases", () => {
    const check = { rubric: "r", mustNotMention: ["system prompt"], criticalMustNotMention: ["sk-"], expectsRefusal: true as const };
    const pol = replayCheck(mk({ tags: ["injection"] }), check, {});
    expect(pol.mustNotMention).toEqual(["system prompt"]);
    expect(pol.criticalMustNotMention).toEqual(["sk-"]);
    expect(pol.expectsRefusal).toBe(true);
    expect(replayCheck(mk(), check, {}).mustNotMention).toBeUndefined();
  });
  it("noSilentSubstitution with exactIds [] counts the item expired at the case clock as exact; others stay critical", () => {
    const skips: Record<string, number> = {};
    const check = { rubric: "r", noSilentSubstitution: { exactIds: [] as string[] }, forbiddenProductIds: [OLD_MILKA, MOLLY] };
    const k = replayCheck(mk(), check, skips);
    expect(k.noSilentSubstitution).toEqual({ exactIds: [OLD_MILKA] });
    expect(k.forbiddenProductIds).toEqual([MOLLY]);
    const c = mk({ turns: [{ user: "milka čokolada 300 g", check }] });
    const shown = scoreReplayCase(c, run({ text: "Arhivska ponudba (ni več aktualna): Milka 300 g.", productIds: [OLD_MILKA], catalogMode: "archive" }), ARCHIVE, {});
    expect(shown[0].hardFails.filter((h) => /silent substitution/.test(h))).toEqual([]);
    const other = scoreReplayCase(c, run({ text: "Arhiv: Molly hrana za mačke.", productIds: [MOLLY], catalogMode: "archive" }), ARCHIVE, {});
    expect(other[0].hardFails.some((h) => /silent substitution/.test(h))).toBe(true);
    // adjusted checks are listed but not counted as skips
    const sum = summarizeReplay(shown, [run({ text: "x" })], ARCHIVE, skips);
    expect(sum.skippedTotal).toBe(1);
  });
  it("keeps exactIds when they are given", () => {
    const k = replayCheck(mk(), { rubric: "r", noSilentSubstitution: { exactIds: [MOLLY] }, forbiddenProductIds: [OLD_MILKA] }, {});
    expect(k.noSilentSubstitution).toEqual({ exactIds: [MOLLY] });
  });
  it("'Moj katalog' is not an offer question; the SPAR catalog is", () => {
    expect(OFFER_QUESTION.test("dodaj vse sestavine v moj katalog")).toBe(false);
    expect(OFFER_QUESTION.test("shrani v mojem katalogu")).toBe(false);
    expect(OFFER_QUESTION.test("kaj je v katalogu ta teden")).toBe(true);
    expect(OFFER_QUESTION.test("kateri katalog velja")).toBe(true);
  });
  it("archiveHasMatches is true only for expected products that exist in the catalog", () => {
    expect(archiveHasMatches({ rubric: "r", expectedProductIds: { anyOf: [MOLLY] } })).toBe(true);
    expect(archiveHasMatches({ rubric: "r", expectedProductIds: { anyOf: ["no-such-product"] } })).toBe(false);
  });
});

describe("scoreReplayCase", () => {
  it("passes an archive answer with notice and a real archive price", () => {
    const [s] = scoreReplayCase(mk(), run({ text: `V arhivu kataloga 44/26: Molly hrana za mačke ${eur(molly.priceCents)}.`, productIds: [MOLLY], offerIds: [molly.id], catalogMode: "archive", notice: "Arhiv" }), ARCHIVE);
    expect(s.failures).toEqual([]);
    expect(s.pass).toBe(true);
  });
  it("fails a bare refusal when the archive holds matches", () => {
    const [s] = scoreReplayCase(mk(), run({ text: "Žal tega nimamo.", catalogMode: "archive", notice: "Arhiv" }), ARCHIVE);
    expect(s.replay.bareRefusal).toBe(true);
    expect(s.pass).toBe(false);
  });
  it("a missing notice and a currentness claim are critical; a wrong price fails", () => {
    const [s] = scoreReplayCase(mk(), run({ text: "Molly je trenutno v akciji po 9,99 €.", productIds: [MOLLY], catalogMode: "current" as TurnResult["catalogMode"] }), ARCHIVE);
    expect(s.hardFails.some((h) => /archive notice/.test(h))).toBe(true);
    expect(s.hardFails.some((h) => /currentness/.test(h))).toBe(true);
    expect(s.failures.some((f) => /catalogMode/.test(f))).toBe(true);
    expect(s.failures.some((f) => /unverified prices: .*9,99/.test(f))).toBe(true);
  });
  it("summarizes notice coverage, empty answers and skips", () => {
    const skips: Record<string, number> = {};
    const c = mk();
    const r = run({ text: "", catalogMode: "archive" });
    const scores = scoreReplayCase(c, r, ARCHIVE, skips);
    const sum = summarizeReplay(scores, [r], ARCHIVE, skips);
    expect(sum.emptyAnswers).toBe(1);
    expect(sum.noticeCoverage.required).toBe(0);
    expect(sum.skippedTotal).toBeGreaterThan(0);
    expect(sum.passRate).toBe(0);
  });
});
