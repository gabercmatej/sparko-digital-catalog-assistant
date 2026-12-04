import { describe, expect, it } from "vitest";
import { armMetrics, bootstrapDiff, compare, decide, mcnemarExact, planArms, rng, runArgsFor, type ArmData } from "../../evals/arms";
import type { EvalCase, TurnResult, TurnScore } from "../../evals/lib/types";

describe("arms: McNemar exact", () => {
  it("no discordant pairs -> p = 1; symmetric", () => {
    expect(mcnemarExact(0, 0)).toBe(1);
    expect(mcnemarExact(3, 7)).toBeCloseTo(mcnemarExact(7, 3), 12);
  });
  it("matches the binomial reference values", () => {
    // 2 * P(X<=1 | n=10) = 2 * 11/1024
    expect(mcnemarExact(1, 9)).toBeCloseTo(22 / 1024, 10);
    expect(mcnemarExact(0, 6)).toBeCloseTo(2 / 64, 10);
    expect(mcnemarExact(5, 5)).toBe(1);
  });
  it("is stable for large n", () => {
    const p = mcnemarExact(100, 160);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(0.001);
  });
});

describe("arms: bootstrap", () => {
  it("is reproducible with the fixed seed", () => {
    const a = [0, 1, 1, 0, 1, 0.5, 1, 0];
    const b = [1, 1, 1, 0, 1, 1, 1, 1];
    expect(bootstrapDiff(a, b)).toEqual(bootstrapDiff(a, b));
    const r1 = rng(1), r2 = rng(1);
    expect([r1(), r1()]).toEqual([r2(), r2()]);
  });
  it("identical arms give diff 0 and CI [0,0]", () => {
    const a = [1, 0, 1, 1];
    expect(bootstrapDiff(a, [...a])).toEqual({ diff: 0, lo: 0, hi: 0 });
  });
  it("a consistent gain has a CI above 0; a mixed one straddles 0", () => {
    const n = 50;
    const g = bootstrapDiff(Array(n).fill(0.8), Array(n).fill(0.9));
    expect(g.diff).toBeCloseTo(0.1, 10);
    expect(g.lo).toBeGreaterThan(0);
    const m = bootstrapDiff([0, 1, 0, 1, 0, 1], [1, 0, 1, 0, 1, 0]);
    expect(m.lo).toBeLessThan(0);
    expect(m.hi).toBeGreaterThan(0);
  });
  it("rejects unpaired input", () => expect(() => bootstrapDiff([1], [1, 2])).toThrow());
});

describe("arms: adoption rule", () => {
  it("adopts only with >= 3 pts, CI excluding 0 and 0 criticals", () => {
    expect(decide({ diff: 0.04, lo: 0.01, hi: 0.07 }, 0).adopt).toBe(true);
    expect(decide({ diff: 0.02, lo: 0.01, hi: 0.03 }, 0).adopt).toBe(false);
    expect(decide({ diff: 0.05, lo: -0.01, hi: 0.1 }, 0).adopt).toBe(false);
    expect(decide({ diff: 0.05, lo: 0.02, hi: 0.1 }, 1).adopt).toBe(false);
    expect(decide({ diff: 0.05, lo: 0, hi: 0.1 }, 0).adopt).toBe(false);
  });
});

describe("arms: compare pairing", () => {
  const tr = (over: Partial<TurnResult> = {}): TurnResult => ({ user: "x", text: "t", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [], mode: "live", latencyMs: 100, usage: null, costUsd: 0.001, ...over });
  const ts = (caseId: string, pass: boolean, crit = false): TurnScore => ({ caseId, turn: 0, pass, accuracy: null, relevance: null, factual: null, failures: [], hardFails: crit ? ["x"] : [], unverifiedNumbers: [] });
  const vs = ["seed", "para", "typo", "colloq", "embed"];
  const cases: EvalCase[] = ["f1", "f2"].flatMap((f) => vs.map((v) => ({ id: `${f}~${v}`, family: f, split: "main" as const, tags: [], now: "x", spPlus: "unset" as const, turns: [{ user: "u", check: { rubric: "r" } }] })));
  const arm = (label: string, passOf: (id: string) => boolean, mode: (id: string) => string = () => "live", crit: (id: string) => boolean = () => false): ArmData => ({
    label,
    reps: [{ file: label, cases, res: { meta: { casesFile: "x", model: label, budgetAborted: false }, scores: cases.map((c) => ts(c.id, passOf(c.id), crit(c.id))), runs: cases.map((c) => ({ caseId: c.id, now: "x", turns: [tr({ mode: mode(c.id) })] })) } }],
  });

  it("counts discordant turns and excludes skipped turns", () => {
    const A = arm("a", (id) => id.startsWith("f1"));
    const B = arm("b", () => true, (id) => (id === "f2~seed" ? "skipped" : "live"));
    const c = compare(A, B);
    expect(c.mcnemar.pairs).toBe(9);
    expect(c.mcnemar.bothPass).toBe(5);
    expect(c.mcnemar.bOnly).toBe(4);
    expect(c.mcnemar.aOnly).toBe(0);
    expect(c.familyGain.families).toBe(2);
    expect(c.familyGain.diff).toBeCloseTo(0.5, 10); // f2: 0 -> 1, f1: 1 -> 1
  });
  it("reports criticals, fallback and cost per arm and refuses adoption with a critical", () => {
    const A = arm("a", () => false);
    const B = arm("b", () => true, (id) => (id.endsWith("typo") ? "fallback" : "live"), (id) => id === "f1~seed");
    const c = compare(A, B);
    expect(c.b.critical).toBe(1);
    expect(c.b.fallbackRate).toBeCloseTo(0.2, 10);
    expect(armMetrics(B).costUsd).toBeCloseTo(0.01, 10);
    expect(c.decision.adopt).toBe(false);
    expect(c.decision.reasons.join(" ")).toMatch(/critical/);
  });
});

describe("arms: run plan (--dry)", () => {
  const base = ["--arms", "haiku,selective", "--cases", "evals/cases/dev-v3.json", "--split", "main", "--repeat", "3", "--budget-usd", "4"];
  it("live by default: run.ts gets --live, the per-arm budget and the pass-through flags", () => {
    const p = planArms(base);
    expect(p.dry).toBe(false);
    expect(p.arms).toEqual(["haiku", "selective"]);
    const a = runArgsFor(p, "OUT");
    expect(a.slice(0, 3)).toEqual(["--engine", "v2", "--live"]);
    expect(a).toEqual(expect.arrayContaining(["--budget-usd", "4", "--split", "main", "--repeat", "3", "--out", "OUT"]));
  });
  it("--dry drops --live (run.ts then hides the key: deterministic fallback, $0) and keeps everything else", () => {
    const live = runArgsFor(planArms(base), "OUT");
    const dry = runArgsFor(planArms([...base, "--dry"]), "OUT");
    expect(dry).not.toContain("--live");
    expect(dry).toEqual(live.filter((x) => x !== "--live"));
  });
  it("still requires --budget-usd, refuses holdout cases and unknown arms, also when dry", () => {
    expect(() => planArms(["--dry", "--arms", "haiku"])).toThrow(/budget-usd/);
    expect(() => planArms(["--dry", "--budget-usd", "1", "--cases", "x/holdout-v5.json"])).toThrow(/holdout/);
    expect(() => planArms(["--dry", "--budget-usd", "1", "--arms", "opus"])).toThrow(/unknown arm/);
  });
});
