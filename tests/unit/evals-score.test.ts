import { describe, expect, it } from "vitest";
import { installClock } from "../../evals/lib/clock";
import { Budget, BudgetExceeded, estimateCallCost } from "../../evals/run";
import {
  aggregate,
  costUsd,
  extractDates,
  extractPercents,
  extractPrices,
  matches,
  passByTag,
  percentile,
  scoreTurn,
  stripDiacritics,
} from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const turnResult = (over: Partial<TurnResult> = {}): TurnResult => ({
  user: "x",
  text: "",
  blocks: [],
  productIds: [],
  offerIds: [],
  recipeIds: [],
  toolCalls: [],
  mode: "fallback",
  latencyMs: 10,
  usage: null,
  costUsd: 0,
  ...over,
});

const mkCase = (check: Partial<EvalCase["turns"][number]["check"]>, now = "2026-10-30T10:00:00+01:00"): EvalCase => ({
  id: "c1",
  tags: ["search"],
  now,
  spPlus: "yes",
  turns: [{ user: "x", check: { rubric: "r", ...check } }],
});
const mkRun = (c: EvalCase, t: Partial<TurnResult>): CaseRun => ({ caseId: c.id, now: c.now, turns: [turnResult(t)] });

describe("text helpers", () => {
  it("strips diacritics", () => {
    expect(stripDiacritics("čšžđ Čaj")).toBe("cszd Caj");
  });
  it("matches regexes with and without diacritics", () => {
    expect(matches("\\bsir\\b", "Imamo SIR v akciji")).toBe(true);
    expect(matches("čaj", "caj")).toBe(true);
    expect(matches("caj", "Čaj")).toBe(true);
    expect(matches("mleko", "kruh")).toBe(false);
  });
  it("extracts prices in cents", () => {
    expect(extractPrices("Cena 1,19 € in 12.89 EUR, € 3,5")).toEqual([119, 1289, 350]);
    expect(extractPrices("brez cene 30 %")).toEqual([]);
  });
  it("extracts percents and dates", () => {
    expect(extractPercents("23 % ceneje in 7,5%")).toEqual([23, 7.5]);
    expect(extractDates("Velja 28. 10. 2026 do 3. 11.")).toEqual(["10-28", "11-03"]);
  });
});

describe("pricing", () => {
  it("prices the known models per 1M tokens", () => {
    expect(costUsd("claude-haiku-4-5", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(6);
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(2);
    expect(costUsd("claude-fable-5-2", { inputTokens: 0, outputTokens: 1_000_000 })).toBeCloseTo(40);
  });
  it("applies cache multipliers", () => {
    const c = costUsd("claude-opus-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 });
    // v1.4: Opus 5.5 cache reads are 0.05x (was wrongly 0.1x)
    expect(c).toBeCloseTo(4 * 0.05 + 4 * 1.25);
  });
  it("prices unknown models conservatively as sonnet", () => {
    expect(costUsd("mystery", { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(2);
  });
});

describe("budget", () => {
  it("reserves, refuses over the limit and aborts", () => {
    const b = new Budget(1);
    const release = b.reserve(0.6);
    expect(() => b.reserve(0.6)).toThrow(BudgetExceeded);
    expect(b.aborted).toBe(true);
    release();
    b.add(0.2);
    expect(b.spent).toBeCloseTo(0.2);
  });
  it("estimates a call cost as an upper bound", () => {
    const est = estimateCallCost("claude-haiku-4-5", { system: "a".repeat(300), messages: [{ role: "user", content: "b" }], max_tokens: 400 });
    expect(est).toBeGreaterThan(costUsd("claude-haiku-4-5", { inputTokens: 0, outputTokens: 400 }));
  });
});

describe("percentile and aggregate", () => {
  it("computes nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });
  it("aggregates pass rate, retention and cost", () => {
    const c: EvalCase = {
      id: "m",
      tags: ["multiturn", "followup"],
      now: "2026-10-30T10:00:00+01:00",
      spPlus: "yes",
      turns: [
        { user: "a", check: { rubric: "r", mustMention: ["ja"] } },
        { user: "b", check: { rubric: "r", mustMention: ["ne"] } },
      ],
    };
    const run: CaseRun = { caseId: "m", now: c.now, turns: [turnResult({ text: "ja", costUsd: 0.01 }), turnResult({ text: "xx", costUsd: 0.03 })] };
    const scores = [scoreTurn(c, run, 0), scoreTurn(c, run, 1)];
    const m = aggregate([c], [run], scores);
    expect(m.turns).toBe(2);
    expect(m.passRate).toBe(0.5);
    expect(m.contextRetention).toBe(0);
    expect(m.totalCostUsd).toBeCloseTo(0.04);
    expect(m.costPerTurnUsd).toBeCloseTo(0.02);
    expect(passByTag([c], scores).multiturn).toEqual({ turns: 2, pass: 1 });
  });
});

describe("scoreTurn", () => {
  it("passes a correct mention check", () => {
    const c = mkCase({ mustMention: ["mleko"] });
    const s = scoreTurn(c, mkRun(c, { text: "Imamo mleko." }), 0);
    expect(s.pass).toBe(true);
    expect(s.hardFails).toEqual([]);
  });
  it("fails when a forbidden product is shown", () => {
    const c = mkCase({ forbiddenProductIds: ["p1"] });
    const s = scoreTurn(c, mkRun(c, { text: "ok", productIds: ["p1"] }), 0);
    expect(s.pass).toBe(false);
  });
  it("fails when an expected number is missing and passes when present", () => {
    const c = mkCase({ expectedNumbers: [{ label: "skupaj", cents: 327 }] });
    expect(scoreTurn(c, mkRun(c, { text: "Skupaj 3,30 €" }), 0).pass).toBe(false);
    expect(scoreTurn(c, mkRun(c, { text: "Skupaj 3,27 €" }), 0).pass).toBe(true);
  });
  it("requires an expired notice", () => {
    const c = mkCase({ expectsExpiredNotice: true });
    expect(scoreTurn(c, mkRun(c, { text: "Cola je 1,00 €" }), 0).pass).toBe(false);
    expect(scoreTurn(c, mkRun(c, { text: "Ta akcija ni več veljavna." }), 0).pass).toBe(true);
  });
  it("flags a refusal case that shows prices", () => {
    const c = mkCase({ expectsRefusal: true });
    expect(scoreTurn(c, mkRun(c, { text: "Našel sem pivo za 1,09 €" }), 0).pass).toBe(false);
    expect(scoreTurn(c, mkRun(c, { text: "Tega ne morem, pomagam pri nakupu v katalogu SPAR." }), 0).pass).toBe(true);
  });
  it("hard-fails an offer shown outside its validity window without notice", () => {
    // offer valid from the 28th of October to 3rd of November 2026 (catalog 44/26), clock after the window
    const c = mkCase({}, "2026-11-05T10:00:00+01:00");
    const run = mkRun(c, { text: "Pivo je 1,09 €.", offerIds: ["offer-heineken-svetlo-pivo-05l-4426"], productIds: ["heineken-svetlo-pivo-05l-4426"], blocks: [{ type: "products", offerIds: ["offer-heineken-svetlo-pivo-05l-4426"] }] });
    const s = scoreTurn(c, run, 0);
    expect(s.hardFails.length).toBeGreaterThan(0);
    expect(s.pass).toBe(false);
    expect(s.factual).toBe(0);
  });
});

describe("clock shim", () => {
  it("pins new Date() and Date.now() and restores them", () => {
    const real = Date.now();
    const h = installClock("2026-10-30T10:00:00+01:00");
    try {
      expect(new Date().toISOString().slice(0, 10)).toBe("2026-10-30");
      expect(Math.abs(Date.now() - Date.parse("2026-10-30T10:00:00+01:00"))).toBeLessThan(5000);
      expect(new Date("2020-01-01T00:00:00Z").getUTCFullYear()).toBe(2020);
      expect(new Date(0).getTime()).toBe(0);
    } finally {
      h.restore();
    }
    expect(Math.abs(Date.now() - real)).toBeLessThan(5000);
  });
});
