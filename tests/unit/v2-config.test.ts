import { describe, expect, it, vi } from "vitest";
import { routeSignals } from "@/lib/assistant/v2/engine";
import { emptyState } from "@/lib/assistant/v2/state";
import { HAIKU_MODEL, SONNET_MODEL, V2_DEFAULT_MODEL, costByModel, costUsd, isKnownModel, isLongPrompt, planModels, resolveModel, resolveRouting } from "@/lib/assistant/v2/config";

describe("CHAT_V2_MODEL_ROUTING (S5 Change 8)", () => {
  it("unset → haiku; known values are case-insensitive; unknown → haiku with one warning that omits the value", () => {
    const warn = vi.fn();
    expect(resolveRouting({}, warn)).toBe("haiku");
    expect(resolveRouting({ CHAT_V2_MODEL_ROUTING: " Selective " }, warn)).toBe("selective");
    expect(resolveRouting({ CHAT_V2_MODEL_ROUTING: "sonnet" }, warn)).toBe("sonnet");
    expect(warn).not.toHaveBeenCalled();
    expect(resolveRouting({ CHAT_V2_MODEL_ROUTING: "opus-always" }, warn)).toBe("haiku");
    expect(resolveRouting({ CHAT_V2_MODEL_ROUTING: "opus-always" }, warn)).toBe("haiku");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain("opus-always");
  });

  it("planModels: haiku keeps the base model everywhere, sonnet uses Sonnet everywhere", () => {
    const busy = { stateful: true, planning: true };
    expect(planModels("haiku", HAIKU_MODEL, busy)).toEqual({ loop: HAIKU_MODEL, repair: HAIKU_MODEL, reason: "base" });
    expect(planModels("sonnet", HAIKU_MODEL, { stateful: false, planning: false })).toEqual({ loop: SONNET_MODEL, repair: SONNET_MODEL, reason: "sonnet" });
  });

  it("planModels selective: a plain turn stays on the base model but repairs on Sonnet; planning / stateful escalate", () => {
    expect(planModels("selective", HAIKU_MODEL, { stateful: false, planning: false })).toEqual({ loop: HAIKU_MODEL, repair: SONNET_MODEL, reason: "base" });
    expect(planModels("selective", HAIKU_MODEL, { stateful: true, planning: false })).toEqual({ loop: SONNET_MODEL, repair: SONNET_MODEL, reason: "stateful" });
    expect(planModels("selective", HAIKU_MODEL, { stateful: true, planning: true }).reason).toBe("planning");
  });

  it("costByModel prices each model on its own card and sums them", () => {
    const t = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const r = costByModel({ [HAIKU_MODEL]: t, [SONNET_MODEL]: t });
    expect(r.byModel[HAIKU_MODEL]).toBeCloseTo(0.1, 6);
    expect(r.byModel[SONNET_MODEL]).toBeCloseTo(2, 6);
    expect(r.total).toBeCloseTo(2.1, 6);
  });
});

describe("CHAT_V2_MODEL is validated (F-10)", () => {
  it("unset or blank → the default model, no warning", () => {
    const warn = vi.fn();
    expect(resolveModel({}, warn)).toBe(V2_DEFAULT_MODEL);
    expect(resolveModel({ CHAT_V2_MODEL: "  " }, warn)).toBe(V2_DEFAULT_MODEL);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a known id is used as given", () => {
    const warn = vi.fn();
    for (const id of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]) expect(resolveModel({ CHAT_V2_MODEL: ` ${id} ` }, warn)).toBe(id);
    expect(warn).not.toHaveBeenCalled();
  });

  it("an unknown or misspelt id falls back to the default and warns once per value", () => {
    const warn = vi.fn();
    expect(resolveModel({ CHAT_V2_MODEL: "claude-haiku-5.5" }, warn)).toBe(V2_DEFAULT_MODEL);
    expect(resolveModel({ CHAT_V2_MODEL: "claude-haiku-5.5" }, warn)).toBe(V2_DEFAULT_MODEL);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain("claude-haiku-5.5"); // the env value itself is not logged
    expect(resolveModel({ CHAT_V2_MODEL: "gpt-x" }, warn)).toBe(V2_DEFAULT_MODEL);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(isKnownModel("claude-sonnet-4-5")).toBe(false); // retired
    expect(isKnownModel(V2_DEFAULT_MODEL)).toBe(true);
  });
});

const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe("costUsd list prices (round 2 item 9)", () => {
  it("Haiku 5.5: $0.10 / $0.50 per MTok, cache read 0.1×, cache write 1.25×", () => {
    expect(costUsd({ model: "claude-haiku-5-5", ...zero, inputTokens: 1_000_000 })).toBeCloseTo(0.1, 6);
    expect(costUsd({ model: "claude-haiku-5-5", ...zero, outputTokens: 1_000_000 })).toBeCloseTo(0.5, 6);
    expect(costUsd({ model: "claude-haiku-5-5", ...zero, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.01, 6);
    expect(costUsd({ model: "claude-haiku-5-5", ...zero, cacheWriteTokens: 1_000_000 })).toBeCloseTo(0.125, 6);
  });

  it("Haiku 5.5 calls with a prompt above 100K tokens are billed at $0.50 / $2.50", () => {
    const long = { inputTokens: 150_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(isLongPrompt(long)).toBe(true);
    expect(isLongPrompt({ inputTokens: 60_000, cacheReadTokens: 40_000, cacheWriteTokens: 0 })).toBe(false);
    expect(isLongPrompt({ inputTokens: 60_000, cacheReadTokens: 40_001, cacheWriteTokens: 0 })).toBe(true);
    // one long call + one short call (10K in, 1K out)
    const total = { inputTokens: 160_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const expected = (150_000 * 0.5 + 1_000 * 2.5 + 10_000 * 0.1 + 1_000 * 0.5) / 1_000_000;
    expect(costUsd({ model: "claude-haiku-5-5", ...total, longPrompt: long })).toBeCloseTo(expected, 6);
    // a model without a long card ignores the split
    expect(costUsd({ model: "claude-sonnet-5-5", ...total, longPrompt: long })).toBeCloseTo((160_000 * 2 + 2_000 * 10) / 1_000_000, 6);
  });

  it("Sonnet 5.5 and Opus 5.5 cache reads cost 0.05× input", () => {
    expect(costUsd({ model: "claude-sonnet-5-5", ...zero, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.1, 6);
    expect(costUsd({ model: "claude-opus-5-5", ...zero, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 6);
    expect(costUsd({ model: "claude-opus-5-5", ...zero, inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(24, 6);
    expect(costUsd({ model: "claude-opus-5", ...zero, inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(30, 6);
  });

  it("an unknown model is costed at the highest known rate and logged once, never at a silent guess", () => {
    const warn = vi.fn();
    const u = { model: "claude-unknown-9", ...zero, inputTokens: 1_000_000 };
    expect(costUsd(u, warn)).toBeCloseTo(10, 6);
    expect(costUsd(u, warn)).toBeCloseTo(10, 6);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("routeSignals (S5 Change 8): from state + follow-up, no classifier", () => {
  const shown = () => {
    const s = emptyState();
    s.referents.shown = [{ ordinal: 1, productId: "p", offerId: "o", turn: 1 }];
    return s;
  };
  const none = { kinds: [], unresolvedReferent: false };

  it("a first message is neither stateful nor planning", () => {
    expect(routeSignals(emptyState(), emptyState(), none, { tool: "search_products" })).toEqual({ stateful: false, planning: false });
  });

  it("a refinement of shown products is stateful; a new topic is not", () => {
    expect(routeSignals(shown(), shown(), { ...none, kinds: ["cheaper"] }, null).stateful).toBe(true);
    expect(routeSignals(shown(), shown(), { ...none, kinds: ["cheaper"], newTopic: true }, null).stateful).toBe(false);
    expect(routeSignals(emptyState(), emptyState(), { ...none, kinds: ["cheaper"] }, null).stateful).toBe(false);
  });

  it("meal plans, servings, recipes and basket totals are planning", () => {
    const meal = emptyState();
    meal.goal = { kind: "meal_plan", summary: "večerja" };
    expect(routeSignals(emptyState(), meal, none, null).planning).toBe(true);
    const four = emptyState();
    four.constraints.servings = 4;
    expect(routeSignals(emptyState(), four, none, null).planning).toBe(true);
    expect(routeSignals(emptyState(), emptyState(), none, { tool: "find_recipes", recipeId: "r1" }).planning).toBe(true);
    expect(routeSignals(emptyState(), emptyState(), none, { tool: "price_basket" }).planning).toBe(true);
    expect(routeSignals(emptyState(), emptyState(), { ...none, basket: { includeBasket: true } }, null).planning).toBe(true);
  });
});
