import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { getTool } from "@/lib/assistant/v2/tools";
import { validateSentence } from "@/lib/assistant/v2/validator";
import { getProduct } from "@/lib/catalog";

// The answer may not deny a pack size the tools returned: "Sira X v 300 g v katalogih ni" while "Sir X navadna, 300 g"
// is among the results is a false absence. A pack size the tools did not return may be denied.

const ASOF = "2026-10-30";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function ledgerFor(query: string): Promise<{ l: TurnLedger; names: string[] }> {
  const tool = getTool("search_products")!;
  const parsed = tool.parse({ query, max_price_cents: null, diet: null, exclude_terms: null, banner: null, include_expired: false, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(parsed.message);
  const r = (await tool.run(parsed.value, ctx)) as ToolResult<unknown>;
  if (!r.ok) throw new Error("search failed");
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return { l, names: r.productIds.map((id) => getProduct(id)?.name ?? "") };
}

describe("false absence", () => {
  it("flags denying a returned product's pack size", async () => {
    const { l, names } = await ledgerFor("sir livada");
    expect(names.some((n) => /livada/i.test(n))).toBe(true);
    const v = validateSentence("Sira Livada v 300 g v trenutnih katalogih ni, zato primerjave na kg ne morem narediti.", l);
    expect(v.some((x) => /ne trdi, da ga ni/.test(x.reason))).toBe(true);
    expect(validateSentence("Sira Livada v 300 g ne najdem.", l).some((x) => /ne trdi/.test(x.reason))).toBe(true);
  });

  it("allows denying a pack size that was not returned, and stating the returned one", async () => {
    const { l } = await ledgerFor("sir livada");
    expect(validateSentence("Sira Livada v 500 g v trenutnih katalogih ni.", l).filter((x) => /ne trdi/.test(x.reason))).toEqual([]);
    expect(validateSentence("Livade 500 g ni, najbližji je Sir Livada navadna, 300 g.", l).filter((x) => /ne trdi/.test(x.reason))).toEqual([]);
    expect(validateSentence("Sir Livada navadna v 300 g je v katalogu.", l).filter((x) => /ne trdi/.test(x.reason))).toEqual([]);
  });
});
