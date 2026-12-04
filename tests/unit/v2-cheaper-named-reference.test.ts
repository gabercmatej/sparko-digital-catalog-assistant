import { describe, expect, it } from "vitest";
import type { ToolContext, ToolResult } from "@/lib/assistant/v2/contracts";
import { autoProductsBlock } from "@/lib/assistant/v2/blocks";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { cheaperReference, emptyState, interpretFollowUp, matchesNamedReference } from "@/lib/assistant/v2/state";
import { getTool } from "@/lib/assistant/v2/tools";
import { validateSentence } from "@/lib/assistant/v2/validator";
import { getOffer, getProduct } from "@/lib/catalog";

// "Cenejše od <brand product>" as the first message: there is no shown product to anchor on, and the model may reach
// the reference through any tool. The product the user named is never a card (it may still be named), and when the
// tools surface exactly one such product its price is the ceiling for the other cards.

const ASOF = "2026-10-30";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function search(query: string): Promise<ToolResult<unknown>> {
  const tool = getTool("search_products")!;
  const parsed = tool.parse({ query, max_price_cents: null, diet: null, exclude_terms: null, banner: null, include_expired: false, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(parsed.message);
  return (await tool.run(parsed.value, ctx)) as ToolResult<unknown>;
}

const cardOffers = (l: TurnLedger, text: string): string[] => ((autoProductsBlock(text, l)?.block as { offerIds?: string[] } | undefined)?.offerIds ?? []).slice();

describe("named cheaper reference", () => {
  it("is read only when the phrase after 'od' names a brand", () => {
    expect(cheaperReference("kaj je cenejše od tuborga, za pivo")).toEqual({ brand: ["tuborga"], other: [] });
    expect(cheaperReference("nekaj cenejšega od nivea gela za prhanje")?.brand).toEqual(["nivea"]);
    // A kind of product is not one reference: hiding every beer / shower gel would hide the answer.
    expect(cheaperReference("kaj je cenejše od piva")).toBeNull();
    expect(cheaperReference("nekaj cenejšega od gela za prhanje")).toBeNull();
    expect(cheaperReference("pokaži cenejše pivo")).toBeNull();
  });

  it("first-turn follow-up carries the reference; an anchored one does not", () => {
    expect(interpretFollowUp("kaj je cenejše od tuborga, za pivo", emptyState()).cheaperThan?.brand).toEqual(["tuborga"]);
    expect(interpretFollowUp("kaj je cenejše od piva", emptyState()).cheaperThan).toBeUndefined();
  });

  it("tells the model that cheaper than a named product means a lower pack price", () => {
    const named = interpretFollowUp("nekaj cenejšega od nivea gela za prhanje", emptyState()).hints.join(" ");
    expect(named).toMatch(/nižjo ceno pakiranja/);
    // A kind of product has no single pack price to undercut.
    const kind = interpretFollowUp("kaj je cenejše od piva", emptyState()).hints.join(" ");
    expect(kind).not.toMatch(/nižjo ceno pakiranja/);
  });

  it("the reference found by search is never a card and caps the other cards' price", async () => {
    const r = await search("gel za prhanje");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ref = cheaperReference("nekaj cenejšega od nivea gela za prhanje")!;
    const nivea = r.productIds.filter((id) => matchesNamedReference(getProduct(id)?.name ?? "", ref));
    expect(nivea.length).toBe(1);

    const l = new TurnLedger(ASOF);
    l.addResult(r);
    l.setDisplayPolicy({ hideNamed: ref });
    const ceiling = l.ceilingCents();
    expect(ceiling).not.toBeNull();

    const shownCards = r.offerIds.filter((o) => {
      const productId = getOffer(o)?.productId ?? "";
      return l.displayable(productId, o);
    });
    // Something cheaper is still shown; nothing at or above the reference's price, and never the reference itself.
    expect(shownCards.length).toBeGreaterThan(0);
    for (const o of shownCards) {
      expect(getOffer(o)!.productId).not.toBe(nivea[0]);
      expect(getOffer(o)!.priceCents).toBeLessThan(ceiling!);
    }
    for (const o of r.offerIds) {
      if (getOffer(o)!.productId === nivea[0]) expect(l.displayable(nivea[0], o)).toBe(false);
    }
    expect(cardOffers(l, `${getProduct(nivea[0])!.name} stane več.`)).toEqual([]);
    // Naming the reference stays allowed.
    expect(validateSentence(`${getProduct(nivea[0])!.name} je izhodišče primerjave.`, l)).toEqual([]);
  });

  it("keeps the ceiling when find_alternatives also hides the reference by id", async () => {
    const r = await search("gel za prhanje");
    if (!r.ok) return;
    const ref = cheaperReference("nekaj cenejšega od nivea gela za prhanje")!;
    const nivea = r.productIds.find((id) => matchesNamedReference(getProduct(id)?.name ?? "", ref))!;
    const l = new TurnLedger(ASOF);
    l.addResult(r);
    l.setDisplayPolicy({ hideNamed: ref });
    const before = l.ceilingCents();
    l.setDisplayPolicy({ excludeProductIds: [nivea] });
    expect(l.ceilingCents()).toBe(before);
    for (const o of r.offerIds) {
      const off = getOffer(o)!;
      if (l.displayable(off.productId, o)) expect(off.priceCents).toBeLessThan(before!);
    }
  });

  it("without a policy nothing changes", async () => {
    const r = await search("gel za prhanje");
    if (!r.ok) return;
    const l = new TurnLedger(ASOF);
    l.addResult(r);
    expect(l.ceilingCents()).toBeNull();
  });
});
