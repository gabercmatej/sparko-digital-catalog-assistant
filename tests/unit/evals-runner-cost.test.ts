import { describe, expect, it } from "vitest";
import { costAndToolsMarkdown, costByModelTotals, toolInputsFromDone, turnCostFromUsage } from "../../evals/run";
import { costUsd } from "../../evals/score";
import type { CaseRun, TurnResult, TurnUsage } from "../../evals/lib/types";

const usage = (model: string, over: Partial<TurnUsage> = {}): TurnUsage => ({ model, inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 2, ...over });
const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});

describe("E3 turn cost", () => {
  it("haiku-only turn without costUsd/byModel: unchanged rate-card cost, one byModel entry", () => {
    const u = usage("claude-haiku-5-5");
    const r = turnCostFromUsage({ model: u.model }, u);
    expect(r.costUsd).toBeCloseTo(costUsd(u.model, u), 10);
    expect(Object.keys(r.byModel)).toEqual(["claude-haiku-5-5"]);
    expect(r.byModel["claude-haiku-5-5"].costUsd).toBeCloseTo(r.costUsd, 10);
  });

  it("routed turn: prefers done.usage.costUsd over the upper bound of usage.model", () => {
    const u = usage("claude-sonnet-5-5", { inputTokens: 12_000, outputTokens: 700 });
    const byModel = {
      "claude-haiku-5-5": { inputTokens: 8_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.0095 },
      "claude-sonnet-5-5": { inputTokens: 4_000, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.018 },
    };
    const r = turnCostFromUsage({ model: u.model, costUsd: 0.0275, byModel }, u);
    expect(r.costUsd).toBe(0.0275);
    expect(r.costUsd).toBeLessThan(costUsd(u.model, u));
    expect(r.byModel).toEqual(byModel);
  });

  it("byModel without costUsd: each model priced at its own rate card and summed", () => {
    const u = usage("claude-sonnet-5-5");
    const h = { inputTokens: 8_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const s = { inputTokens: 2_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const r = turnCostFromUsage({ model: u.model, byModel: { "claude-haiku-5-5": h, "claude-sonnet-5-5": s } }, u);
    const expected = costUsd("claude-haiku-5-5", h) + costUsd("claude-sonnet-5-5", s);
    expect(r.costUsd).toBeCloseTo(expected, 10);
    expect(r.byModel["claude-haiku-5-5"].costUsd).toBeCloseTo(costUsd("claude-haiku-5-5", h), 10);
  });

  it("sums byModel across turns and falls back to usage.model for older turns", () => {
    const runs: CaseRun[] = [
      {
        caseId: "a", now: "2026-12-04T10:00:00+01:00",
        turns: [
          tr({ usage: usage("claude-sonnet-5-5"), costUsd: 0.03, costByModel: { "claude-haiku-5-5": { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 }, "claude-sonnet-5-5": { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 } } }),
          tr({ usage: usage("claude-haiku-5-5", { inputTokens: 7, outputTokens: 1 }), costUsd: 0.005 }),
          tr({ usage: null, costUsd: 0, mode: "skipped" }),
        ],
      },
    ];
    const t = costByModelTotals(runs);
    expect(t["claude-haiku-5-5"]).toMatchObject({ turns: 2, inputTokens: 12, outputTokens: 2 });
    expect(t["claude-haiku-5-5"].costUsd).toBeCloseTo(0.015, 10);
    expect(t["claude-sonnet-5-5"]).toMatchObject({ turns: 1, costUsd: 0.02 });
    const md = costAndToolsMarkdown(runs);
    expect(md).toMatch(/## Cost by model/);
    expect(md).toMatch(/\| claude-sonnet-5-5 \| 1 \| 3 \| 2 \| 0 \| 0 \| \$0\.0200 \|/);
  });
});

describe("E1 tool inputs", () => {
  it("keeps done.trace.toolInputs with name, input and ok", () => {
    const ev = { type: "done", trace: { stopReasons: [], toolInputs: [{ name: "get_active_offers", input: { category: "vse" }, ok: false }, { name: "search_products", input: { query: "mleko" }, ok: true }] } };
    expect(toolInputsFromDone(ev)).toEqual([
      { name: "get_active_offers", input: { category: "vse" }, ok: false },
      { name: "search_products", input: { query: "mleko" }, ok: true },
    ]);
  });
  it("is undefined when the engine does not expose them", () => {
    expect(toolInputsFromDone({ type: "done" })).toBeUndefined();
    expect(toolInputsFromDone({ type: "done", trace: { stopReasons: [] } })).toBeUndefined();
  });
  it("lists failed tool calls with their inputs in the report", () => {
    const runs: CaseRun[] = [{ caseId: "e-top-discount~seed", now: "2026-12-04T10:00:00+01:00", turns: [tr({ toolInputs: [{ name: "get_active_offers", input: { category: "vse" }, ok: false }, { name: "search_products", input: { query: "x" }, ok: true }] })] }];
    const md = costAndToolsMarkdown(runs);
    expect(md).toMatch(/## Failed tool calls with inputs \(1\)/);
    expect(md).toContain('`e-top-discount~seed` turn 1: `get_active_offers` {"category":"vse"}');
    expect(md).not.toContain("search_products");
  });
});
