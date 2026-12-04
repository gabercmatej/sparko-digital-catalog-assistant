import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { autoProductsBlock } from "@/lib/assistant/v2/blocks";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { hideAlternativesReference } from "@/lib/assistant/v2/orchestrator";
import { getTool } from "@/lib/assistant/v2/tools";
import { validateSentence } from "@/lib/assistant/v2/validator";

// "Cenejše od X": the reference X is what the user already has in mind. It may be named with its price to explain the
// comparison, but it is never one of the answer's cards (live path and prefetch path share hideAlternativesReference).

const ASOF = "2026-10-30";
// Heineken 0,5 l has a like-for-like cheaper beer (Tuborg). Tuborg itself has none since find_alternatives stopped
// offering alcohol-free beer as a cheaper version of a regular one (82ce853).
const REF = "heineken-svetlo-pivo-05l-4426";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function alternatives(mode: string): Promise<ToolResult<unknown>> {
  return (await getTool("find_alternatives")!.run({ product_id: REF, mode, banner: null, limit: 5 }, ctx)) as ToolResult<unknown>;
}

function offerIds(block: { block: unknown } | null): string[] {
  return ((block?.block as { offerIds?: string[] } | undefined)?.offerIds ?? []).slice();
}

describe("find_alternatives reference", () => {
  it("is never a card, though it stays a known product", async () => {
    const r = await alternatives("cheaper");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const others = r.productIds.filter((id) => id !== REF);
    expect(others.length).toBeGreaterThan(0);

    const l = new TurnLedger(ASOF);
    l.addResult(r);
    hideAlternativesReference("find_alternatives", r, l);

    const refOffer = `offer-${REF}`;
    expect(l.displayable(REF, refOffer)).toBe(false);
    const block = autoProductsBlock("Heineken svetlo pivo 0,5 l je dražji od drugih piv.", l);
    expect(offerIds(block)).not.toContain(refOffer);
    // Naming the reference is still allowed (no unknown-product claim).
    expect(validateSentence("Heineken svetlo pivo 0,5 l je izhodišče primerjave.", l)).toEqual([]);
  });

  it("other tools and failed results change nothing", async () => {
    const r = await alternatives("cheaper");
    const l = new TurnLedger(ASOF);
    if (r.ok) l.addResult(r);
    hideAlternativesReference("search_products", r, l);
    hideAlternativesReference("find_alternatives", { ok: false, asOf: ASOF, code: "not_found", message: "x" }, l);
    expect(l.displayable(REF, `offer-${REF}`)).toBe(true);
  });
});
