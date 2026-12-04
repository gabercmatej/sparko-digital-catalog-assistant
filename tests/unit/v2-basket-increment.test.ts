import { describe, expect, it } from "vitest";
import type { SessionState } from "@/lib/assistant/v2/contracts";
import { emptyState, interpretFollowUp, packCount } from "@/lib/assistant/v2/state";

// "Dodaj še eno mleko" with milk already on the shopping list means one more pack of that line, priced with the rest
// of the list; it is not a search for another (cheapest) milk. A word that does not fit the line still names a new
// product.

const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";

function withMilk(packs: number): SessionState {
  const base = emptyState();
  return {
    ...base,
    referents: { ...base.referents, shown: [{ productId: MILK, offerId: `offer-${MILK}`, ordinal: 1, turn: 1 }] },
    basket: { lines: [{ n: 1, productId: MILK, packs, status: "to_buy" }] },
  };
}

const basket = (q: string, s: SessionState) => interpretFollowUp(q, s).basket;

describe("pack count", () => {
  it("a unit is a whole word: '2 mleka' is two packs, '2 ml' / '5 eurov' / '3 kg' are not counts", () => {
    expect(packCount("dodaj se 2 mleka")).toBe(2);
    expect(packCount("3 litre")).toBe(3);
    expect(packCount("2 ml")).toBeNull();
    expect(packCount("do 5 eurov")).toBeNull();
    expect(packCount("3 kg")).toBeNull();
    expect(packCount("2 l")).toBeNull();
  });
});

describe("adding to a line already on the list", () => {
  it("'še eno mleko' adds one pack to the milk line and keeps the rest of the list", () => {
    const b = basket("Dodaj še eno mleko. Koliko zdaj?", withMilk(1));
    expect(b?.includeBasket).toBe(true);
    expect(b?.referent).toMatchObject({ productId: MILK, packs: 2 });
    expect(b?.addQuery).toBeUndefined();
  });

  it("'še 2' adds two packs", () => {
    expect(basket("dodaj še 2 mleka", withMilk(1))?.referent).toMatchObject({ productId: MILK, packs: 3 });
  });

  it("a word the line does not fit is a new product", () => {
    const b = basket("dodaj še 2 kisla mleka", withMilk(1));
    expect(b?.referent).toBeUndefined();
    expect(b?.addQuery?.query).toContain("kisl");
  });

  it("another product is a new line", () => {
    const b = basket("dodaj še en kruh", withMilk(1));
    expect(b?.referent).toBeUndefined();
    expect(b?.addQuery).toMatchObject({ query: "kruh", packs: 1 });
  });
});
