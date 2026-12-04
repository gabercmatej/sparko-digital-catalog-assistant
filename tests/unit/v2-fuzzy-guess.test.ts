import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { autoProductsBlock } from "@/lib/assistant/v2/blocks";
import { fuzzyNameGuesses, hideFuzzyNameGuesses } from "@/lib/assistant/v2/guesses";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { getTool } from "@/lib/assistant/v2/tools";
import { validateSentence } from "@/lib/assistant/v2/validator";

// j-lindt~typo: "cokolado lint" (Lindt is in no catalog) fuzzily matched "Lino Lada" — a name word of that one product.
// The answer asked "Si mislil Lino Lado?" and its auto card then showed Lino Lada as if it were the Lindt the user
// asked for. A guess may be named; it is never a card. A typo of a common word ("kogurt") is a correction and stays.

const ASOF = "2026-10-30";
const LINO = "podravka-lino-lada-4426";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function search(query: string): Promise<ToolResult<unknown>> {
  return (await getTool("search_products")!.run({ query, limit: 8, offset: 0 }, ctx)) as ToolResult<unknown>;
}

function offerIds(block: { block: unknown } | null): string[] {
  return ((block?.block as { offerIds?: string[] } | undefined)?.offerIds ?? []).slice();
}

describe("fuzzy name guesses", () => {
  it("a product matched only through a typo of its unique name word is never a card, but stays nameable", async () => {
    const r = await search("cokolado lint");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.productIds).toContain(LINO);
    expect(fuzzyNameGuesses("search_products", r)).toContain(LINO);

    const l = new TurnLedger(ASOF);
    l.addResult(r);
    hideFuzzyNameGuesses("search_products", r, l);

    expect(l.displayable(LINO, `offer-${LINO}`)).toBe(false);
    expect(offerIds(autoProductsBlock("Lindta v katalogih ni. Si morda mislil Lino Lado?", l))).not.toContain(`offer-${LINO}`);
    expect(validateSentence("Si morda mislil Lino Lado?", l)).toEqual([]);
  });

  it("a typo of a common word is a correction: its cards stay", async () => {
    for (const q of ["kogurt", "nivea gell"]) {
      const r = await search(q);
      expect(r.ok, q).toBe(true);
      if (!r.ok) continue;
      expect(r.productIds.length, q).toBeGreaterThan(0);
      expect(fuzzyNameGuesses("search_products", r), q).toEqual([]);
      const l = new TurnLedger(ASOF);
      l.addResult(r);
      hideFuzzyNameGuesses("search_products", r, l);
      for (const id of r.productIds) expect(l.displayable(id, `offer-${id}`), id).toBe(true);
    }
  });

  it("other tools and failed results change nothing", async () => {
    const r = await search("cokolado lint");
    expect(fuzzyNameGuesses("find_alternatives", r)).toEqual([]);
    expect(fuzzyNameGuesses("search_products", { ok: false, asOf: ASOF, code: "not_found", message: "x" })).toEqual([]);
  });
});
