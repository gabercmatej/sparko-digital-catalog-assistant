import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { familyScores, rescoreRuns } from "../../evals/families";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const dev = JSON.parse(readFileSync("evals/cases/dev-v3.json", "utf8")) as { cases: EvalCase[] };

describe("families --rescore (rescoreRuns)", () => {
  const c = dev.cases.find((x) => x.id === "e-wc-papir~seed")!;
  const PALOMA = "paloma-deluxe-toaletni-papir-10-1-4426";
  const VIOLETA = "violeta-toaletni-papir-strong-soft-mega0826";
  const turn = (text: string) => tr({ text, productIds: [PALOMA, VIOLETA], offerIds: [`offer-${PALOMA}`, `offer-${VIOLETA}`] });

  it("scores stored runs with the current scorer and skips unknown case ids", async () => {
    const runs: CaseRun[] = [
      { caseId: c.id, now: c.now, turns: c.turns.map(() => turn("Violeta 20 rol 5,39 € (0,27 € na rolo), Paloma 10 rol 4,69 € (0,47 € na rolo).")) },
      { caseId: "not-in-case-file", now: c.now, turns: [turn("x")] },
    ];
    const scores = await rescoreRuns([c], runs);
    expect(scores).toHaveLength(c.turns.length);
    expect(scores.every((s) => s.caseId === c.id)).toBe(true);
    expect(scores.flatMap((s) => s.failures).filter((f) => /unverified numbers/.test(f))).toEqual([]);
    const r = familyScores([c], scores);
    expect(r.families.map((f) => f.family)).toEqual(["e-wc-papir"]);
  });

  it("still fails a wrong per-piece price on rescore", async () => {
    const runs: CaseRun[] = [{ caseId: c.id, now: c.now, turns: c.turns.map(() => turn("Paloma 10 rol 4,69 € (0,49 € na rolo).")) }];
    const scores = await rescoreRuns([c], runs);
    expect(scores.some((s) => !s.pass && s.failures.some((f) => /0,49 €/.test(f)))).toBe(true);
  });
});
