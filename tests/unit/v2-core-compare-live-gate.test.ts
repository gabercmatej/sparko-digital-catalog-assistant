/** The paid live comparison must refuse without SPARKO_PAID_API=1, a bounded --budget-usd and a key in the env. */
import { describe, expect, it } from "vitest";
import { checkGate, CONVERSATIONS, parseVariant, worstTurnUsd } from "../../scripts/chat/compare-live";

const KEY = { ANTHROPIC_API_KEY: "test-placeholder" };

describe("compare-live gate", () => {
  it("refuses without SPARKO_PAID_API=1", () => {
    expect(checkGate(["--budget-usd", "5"], { ...KEY }).ok).toBe(false);
    expect(checkGate(["--budget-usd", "5"], { ...KEY, SPARKO_PAID_API: "true" }).ok).toBe(false);
  });
  it("refuses without a bounded --budget-usd", () => {
    const env = { ...KEY, SPARKO_PAID_API: "1" };
    expect(checkGate([], env).ok).toBe(false);
    expect(checkGate(["--budget-usd"], env).ok).toBe(false);
    for (const b of ["0", "-1", "abc", "51", "Infinity"]) expect(checkGate(["--budget-usd", b], env).ok).toBe(false);
  });
  it("refuses without a key in the environment and on unknown variants / a budget below one turn", () => {
    expect(checkGate(["--budget-usd", "5"], { SPARKO_PAID_API: "1" }).ok).toBe(false);
    expect(checkGate(["--budget-usd", "5", "--variants", "core:selective"], { ...KEY, SPARKO_PAID_API: "1" }).ok).toBe(false);
    expect(checkGate(["--budget-usd", "0.01", "--variants", "core:opus"], { ...KEY, SPARKO_PAID_API: "1" }).ok).toBe(false);
  });
  it("accepts a complete invocation (gate only; nothing is run here)", () => {
    const g = checkGate(["--budget-usd", "5"], { ...KEY, SPARKO_PAID_API: "1" });
    expect(g.ok).toBe(true);
    if (g.ok) expect(g.variants.map((v) => `${v.pipeline}:${v.routing === "selective" ? "selective" : v.model}`)).toEqual(["legacy:haiku", "legacy:sonnet", "legacy:opus", "legacy:selective", "core:haiku", "core:sonnet", "core:opus"]);
    expect(worstTurnUsd(parseVariant("core:opus")!)).toBeGreaterThan(worstTurnUsd(parseVariant("core:haiku")!));
    expect(CONVERSATIONS.reduce((n, c) => n + c.turns.length, 0)).toBeGreaterThanOrEqual(20);
  });
});
