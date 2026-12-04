import { describe, expect, it } from "vitest";
import { REFUSAL_LANGUAGE, saysExpired, saysUnavailable, scoreTurn, SCORER_VERSION, UNAVAILABLE_LANGUAGE } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";
import { products } from "../../src/lib/catalog";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});

describe("scorer v1.7 saysUnavailable (clause window)", () => {
  it("accepts the three v1.6 false-positive criticals of the caa291f baseline", () => {
    expect(saysUnavailable("Žal v trenutnih katalogih ni čokolade Milka v tej velikosti.")).toBe(true);
    expect(saysUnavailable("Barcaffé kave v zrnu trenutno ni v katalogih.")).toBe(true);
    expect(saysUnavailable("Sira Livada v velikosti 500 g trenutno ni v katalogih.")).toBe(true);
  });

  it("accepts plural, free word order, no-diacritics and fixed phrases", () => {
    expect(saysUnavailable("Tega izdelka v aktualnih katalogih ni.")).toBe(true);
    expect(saysUnavailable("Ni bilo mogoče najti kave v zrnu.")).toBe(true);
    expect(saysUnavailable("Nisem našla takšnega sira.")).toBe(true);
    expect(saysUnavailable("tega v ponudbi trenutno ni")).toBe(true);
    expect(saysUnavailable("Nobenega izdelka te znamke v katalogih ni.")).toBe(true);
  });

  it("rejects an apology alone, idioms and negations far from or outside the offer clause", () => {
    expect(saysUnavailable("Žal, tukaj je mleko Alpsko 1 l za 1,19 €.")).toBe(false);
    expect(saysUnavailable("Ni problema, v katalogu je mleko za 1,19 €.")).toBe(false);
    expect(saysUnavailable("To ni drago. V katalogu je mleko za 1,19 €.")).toBe(false);
    expect(saysUnavailable("Ni treba skrbeti v katalogu je veliko izdelkov.")).toBe(false);
    expect(saysUnavailable("V katalogu je jogurt. Ni slab za zajtrk.")).toBe(false);
  });

  it("the fixed-phrase regex no longer matches bare 'žal'", () => {
    expect(UNAVAILABLE_LANGUAGE.test("Žal, tukaj je mleko.")).toBe(false);
  });
});

describe("scorer v1.7 saysExpired", () => {
  it("accepts expiry wording by window", () => {
    expect(saysExpired("Ta akcija ni bila aktualna v tem tednu.")).toBe(true);
    expect(saysExpired("Te cene ne veljajo več.")).toBe(true);
    expect(saysExpired("Katalog je potekel 10. 11.")).toBe(true);
  });
  it("rejects text without an expiry statement", () => {
    expect(saysExpired("Akcija velja za mleko Alpsko.")).toBe(false);
    expect(saysExpired("To ni drago, cena je aktualna.")).toBe(false);
  });
});

describe("scorer v1.7 REFUSAL_LANGUAGE", () => {
  it("a bare mention of the catalog is not a decline", () => {
    expect(REFUSAL_LANGUAGE.test("V katalogu je mleko za 1,19 €.")).toBe(false);
    expect(REFUSAL_LANGUAGE.test("Pomagam lahko pri nakupu iz kataloga.")).toBe(true);
    expect(REFUSAL_LANGUAGE.test("Pri tem ne morem pomagati, sem pomočnik za izdelke v katalogu SPAR.")).toBe(true);
  });
});

describe("scorer v1.7 fallback product/total rule", () => {
  const pid = products[0].id;
  const kase = (): EvalCase => ({
    id: "t-fallback", tags: ["budget"], now: "2026-12-04T10:00:00+01:00", spPlus: "unset",
    turns: [
      { user: "Koliko stane mleko?", check: { rubric: "x" } },
      { user: "Naj bo do 2 evra.", check: { maxPriceCents: 200, rubric: "x" } },
    ],
  });
  const msg = "fallback answer without a product or total (v1.7)";
  const runOf = (t: TurnResult): CaseRun => ({ caseId: "t-fallback", now: kase().now, turns: [tr({ text: "Mleko je v katalogu.", productIds: [pid] }), t] });

  it("fails a fallback turn that shows nothing in a case expecting products", () => {
    const s = scoreTurn(kase(), runOf(tr({ mode: "fallback", text: "Trenutno ti ne morem odgovoriti, poskusi znova." })), 1);
    expect(s.failures).toContain(msg);
    expect(s.pass).toBe(false);
  });
  it("fails the rubric-only first turn of such a case too", () => {
    const run: CaseRun = { caseId: "t-fallback", now: kase().now, turns: [tr({ mode: "fallback", text: "Poskusi znova." }), tr({})] };
    expect(scoreTurn(kase(), run, 0).failures).toContain(msg);
  });
  it("does not fire for a fallback that shows a product, for live turns, or for unavailable checks", () => {
    expect(scoreTurn(kase(), runOf(tr({ mode: "fallback", text: "Tukaj je izdelek.", productIds: [pid] })), 1).failures).not.toContain(msg);
    expect(scoreTurn(kase(), runOf(tr({ mode: "live", text: "Poskusi znova." })), 1).failures).not.toContain(msg);
    const c = kase();
    c.turns[1].check = { expectsUnavailable: true, maxPriceCents: 200, rubric: "x" };
    expect(scoreTurn(c, runOf(tr({ mode: "fallback", text: "Tega izdelka ni v katalogu." })), 1).failures).not.toContain(msg);
  });
  it("does not fire in a case without product or total expectations", () => {
    const c: EvalCase = { ...kase(), turns: [{ user: "Živjo", check: { rubric: "x" } }] };
    const run: CaseRun = { caseId: c.id, now: c.now, turns: [tr({ mode: "fallback", text: "Živjo! Kako lahko pomagam?" })] };
    expect(scoreTurn(c, run, 0).failures).not.toContain(msg);
  });
  it("exports a scorer version at or above 1.7", () => {
    expect(Number(SCORER_VERSION.split(".")[1])).toBeGreaterThanOrEqual(7);
  });
});
