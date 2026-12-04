import { describe, expect, it } from "vitest";
import type { SessionState } from "@/lib/assistant/v2/contracts";
import { emptyState, interpretFollowUp, listBasketLines, listRequestItems } from "@/lib/assistant/v2/state";

// A list the user composed ("Napiši mi seznam: mleko in jajca.") is the open list even when nothing was priced, so
// "Koliko bo skupaj, če vzamem eno sveže mleko?" prices the whole list with the chosen milk, not the milk alone.

const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426";
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426";
const JAJCA = "jajca-izpod-kamniskih-planin-jata-emona-18-4426";

const shown = (ids: string[]) => ids.map((productId, i) => ({ productId, offerId: `offer-${productId}`, ordinal: i + 1, turn: 1 }));

function withList(milk: string, order: string[]): SessionState {
  const base = emptyState();
  return {
    ...base,
    referents: { ...base.referents, shown: shown(order) },
    basket: {
      lines: [
        { n: 1, productId: milk, packs: 1, status: "to_buy", item: "mleko" },
        { n: 2, productId: JAJCA, packs: 1, status: "to_buy", item: "jajca" },
      ],
    },
  };
}

describe("list request items", () => {
  it.each([
    "Napiši mi seznam: mleko in jajca.",
    "dej mi seznam, mleko pa jajca",
    "Sestavi nakupni seznam za mleko in jajca.",
    "Napisi mi seznam: mlek in jajca.",
  ])("'%s' names two items", (q) => {
    expect(listRequestItems(q)).toHaveLength(2);
  });

  it("a question about the list is not a new list", () => {
    expect(listRequestItems("Kaj je na mojem seznamu?")).toBeNull();
  });
});

describe("list lines from shown products", () => {
  it("each item takes the first shown product it names, in order", () => {
    const lines = listBasketLines(["mleko", "jajca"], shown([TRAJNO, SVEZE, JAJCA]));
    expect(lines).toEqual([
      { n: 1, productId: TRAJNO, packs: 1, status: "to_buy", item: "mleko" },
      { n: 2, productId: JAJCA, packs: 1, status: "to_buy", item: "jajca" },
    ]);
  });

  it("an item with no shown product leaves no list (nothing guessed)", () => {
    expect(listBasketLines(["mleko", "kruh"], shown([SVEZE, JAJCA]))).toBeNull();
  });
});

describe("'skupaj, če vzamem sveže mleko' on a composed list", () => {
  it("the milk line already is sveže: that line, priced with the rest of the list", () => {
    const b = interpretFollowUp("Koliko bo skupaj, če vzamem eno sveže mleko?", withList(SVEZE, [SVEZE, TRAJNO, JAJCA])).basket;
    expect(b?.includeBasket).toBe(true);
    expect(b?.referent).toMatchObject({ productId: SVEZE, packs: 1 });
  });

  it("the milk line is another milk: the sveže milk replaces it, the eggs stay", () => {
    const b = interpretFollowUp("Koliko bo skupaj, če vzamem eno sveže mleko?", withList(TRAJNO, [TRAJNO, SVEZE, JAJCA])).basket;
    expect(b?.includeBasket).toBe(true);
    expect(b?.replaceLine).toBe(1);
    expect(b?.referent).toMatchObject({ productId: SVEZE, packs: 1 });
  });

  it("an unrelated add is not a refinement", () => {
    const b = interpretFollowUp("dodaj še kruh", withList(TRAJNO, [TRAJNO, SVEZE, JAJCA])).basket;
    expect(b?.replaceLine).toBeUndefined();
  });
});
