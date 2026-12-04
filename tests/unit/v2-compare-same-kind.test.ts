import { describe, expect, it } from "vitest";
import { compareParts, sameKindSides } from "@/lib/assistant/v2/engine";

// "Je cenejši toaletni papir Paloma ali Violeta?": the kind words lead only the first side. A bare brand side may not
// pick another kind of that brand (Mehčalec Violeta) when its results hold the same kind (Violeta toaletni papir).

const row = (product_id: string) => ({ product_id, name: product_id, offer: { offer_id: `offer-${product_id}` } });

describe("comparison sides keep one product kind", () => {
  it("a brand-only side takes the product of the longer side's kind", () => {
    expect(compareParts("je cenejsi toaletni papir paloma ali violeta")).toEqual(["toaletni papir paloma", "violeta"]);
    const sides = [
      { part: "toaletni papir paloma", rows: [row("paloma-deluxe-toaletni-papir-10-1-4426")], row: row("paloma-deluxe-toaletni-papir-10-1-4426") },
      {
        part: "violeta",
        rows: [row("violeta-mehcalec-mega0826"), row("violeta-toaletni-papir-strong-soft-mega0826")],
        row: row("violeta-mehcalec-mega0826"),
      },
    ];
    sameKindSides(sides);
    expect(sides[1].row?.product_id).toBe("violeta-toaletni-papir-strong-soft-mega0826");
    expect(sides[0].row?.product_id).toBe("paloma-deluxe-toaletni-papir-10-1-4426");
  });

  it("leaves equally specific sides and sides without a better match alone", () => {
    const even = [
      { part: "heineken", rows: [row("heineken-svetlo-pivo-05l-4426")], row: row("heineken-svetlo-pivo-05l-4426") },
      { part: "violeta", rows: [row("violeta-mehcalec-mega0826"), row("violeta-toaletni-papir-strong-soft-mega0826")], row: row("violeta-mehcalec-mega0826") },
    ];
    sameKindSides(even);
    expect(even[1].row?.product_id).toBe("violeta-mehcalec-mega0826");

    const only = [
      { part: "toaletni papir paloma", rows: [row("paloma-deluxe-toaletni-papir-10-1-4426")], row: row("paloma-deluxe-toaletni-papir-10-1-4426") },
      { part: "violeta", rows: [row("violeta-mehcalec-mega0826")], row: row("violeta-mehcalec-mega0826") },
    ];
    sameKindSides(only);
    expect(only[1].row?.product_id).toBe("violeta-mehcalec-mega0826");
  });
});
