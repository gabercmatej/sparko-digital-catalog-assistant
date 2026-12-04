import { describe, expect, it } from "vitest";
import type { ToolResult } from "@/lib/assistant/v2/contracts";
import { compareParts } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { hideAlternativesReference } from "@/lib/assistant/v2/orchestrator";

// "Kateri <kind> je ceneje, X ali Y?" is a comparison like "kaj je ceneje, X ali Y?": the kind word belongs to every
// compared product. In a comparison every named product is an answer, so find_alternatives may not hide its reference.

describe("comparison with a kind word", () => {
  it("splits the compared products and carries the kind word", () => {
    expect(compareParts("kateri jogurt je cenejsi, ego ali zelene doline")).toEqual(["jogurt ego", "jogurt zelene doline"]);
    expect(compareParts("katero mleko je ugodnejse na liter: alpsko ali zelene doline")).toEqual(["mleko alpsko", "mleko zelene doline"]);
    // A part that already names the kind is not prefixed again.
    expect(compareParts("kateri sir je ceneje, sir gauda ali edamec")).toEqual(["sir gauda", "sir edamec"]);
    // Without a kind word nothing changes.
    expect(compareParts("perwoll ali weisser riese, kaj je ceneje?")).toEqual(["perwoll", "weisser riese"]);
    expect(compareParts("kje je ceneje")).toBeNull();
  });

  it("find_alternatives does not hide its reference in a comparison turn", () => {
    const result = { ok: true, data: { reference: { product_id: "sir-livada-postrezno-1kg-4426" } }, productIds: [], offerIds: [] } as unknown as ToolResult<unknown>;
    const plain = new TurnLedger("2026-10-30");
    hideAlternativesReference("find_alternatives", result, plain);
    expect(plain.displayable("sir-livada-postrezno-1kg-4426", "offer-sir-livada-postrezno-1kg-4426")).toBe(false);

    const compare = new TurnLedger("2026-10-30");
    compare.setDisplayPolicy({ comparison: true });
    hideAlternativesReference("find_alternatives", result, compare);
    expect(compare.displayable("sir-livada-postrezno-1kg-4426", "offer-sir-livada-postrezno-1kg-4426")).toBe(true);
  });
});
