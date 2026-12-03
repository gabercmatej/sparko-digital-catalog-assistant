import { describe, expect, it, vi } from "vitest";
import { V2_DEFAULT_MODEL, costUsd, isKnownModel, isLongPrompt, resolveModel } from "@/lib/assistant/v2/config";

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
