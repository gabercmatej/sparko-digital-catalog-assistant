/**
 * "Trajno Pomursko mleko je cenejše. Stane 0,99 € za liter, sveže SPAR mleko pa 1,19 €." The second sentence has no name
 * before 0,99 €, so the validator bound it to the next name (sveže mleko) and dropped it as "cena ne pripada izdelku"
 * (dev run c219cdf, e-mleko-compare~seed: the answer lost both prices). A subjectless "Stane …" speaks of the previous
 * sentence's product; it must still be that product's price.
 */
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { getTool } from "@/lib/assistant/v2/tools";
import { validateSentence, validateText } from "@/lib/assistant/v2/validator";

const ASOF = "2026-10-30";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function milkLedger(): Promise<TurnLedger> {
  const tool = getTool("search_products")!;
  const parsed = tool.parse({ query: "mleko", max_price_cents: null, diet: null, exclude_terms: null, banner: null, include_expired: false, limit: 20, offset: 0 });
  if (!parsed.ok) throw new Error(parsed.message);
  const r = await tool.run(parsed.value, ctx);
  if (!r.ok) throw new Error("search_products failed");
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return l;
}

const reasons = (v: { reason: string }[]) => v.map((x) => x.reason);

describe("subjectless price sentence", () => {
  it("binds 'Stane …' to the previous sentence's product", async () => {
    const l = await milkLedger();
    const prev = "Trajno Pomursko mleko je cenejše.";
    expect(validateSentence("Stane 0,99 € za liter, sveže SPAR mleko pa 1,19 € za liter.", l, prev)).toEqual([]);
    expect(validateText("Trajno Pomursko mleko je cenejše. Stane 0,99 € za liter, sveže SPAR mleko pa 1,19 € za liter.", l)).toEqual([]);
  });

  it("still flags a swapped price", async () => {
    const l = await milkLedger();
    const prev = "Trajno Pomursko mleko je cenejše.";
    expect(reasons(validateSentence("Stane 1,19 € za liter.", l, prev))).toContain("cena ne pripada izdelku");
    expect(reasons(validateSentence("Stane 1,19 € za liter, sveže SPAR mleko pa 0,99 €.", l, prev))).toContain("cena ne pripada izdelku");
  });

  it("keeps forward binding without a previous subject", async () => {
    const l = await milkLedger();
    expect(validateSentence("Za 1,19 € dobiš sveže SPAR mleko.", l)).toEqual([]);
    expect(reasons(validateSentence("Za 0,99 € dobiš sveže SPAR mleko.", l))).toContain("cena ne pripada izdelku");
  });
});
