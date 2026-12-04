import { describe, expect, it } from "vitest";
import { basketInput, existingLinesOf } from "@/lib/assistant/v2/orchestrator";

// Product R1: price_basket existing_lines come only from the session list (to_buy lines), never from the model.

const basket = {
  lines: [
    { n: 1, productId: "p1", packs: 2, status: "to_buy" },
    { n: 2, productId: "p2", packs: 1, status: "have_at_home" },
    { n: 3, productId: "p3", packs: 1, status: "removed" },
    { n: 4, productId: "p4", packs: 3, status: "to_buy" },
  ],
};

describe("existingLinesOf", () => {
  it("keeps only to_buy lines, mapped to {product_id, packs}", () => {
    expect(existingLinesOf(basket)).toEqual([
      { product_id: "p1", packs: 2 },
      { product_id: "p4", packs: 3 },
    ]);
  });

  it("is null without a list or without to_buy lines", () => {
    expect(existingLinesOf(null)).toBeNull();
    expect(existingLinesOf(undefined)).toBeNull();
    expect(existingLinesOf({ lines: [] })).toBeNull();
    expect(existingLinesOf({ lines: [{ productId: "p2", packs: 1, status: "have_at_home" }] })).toBeNull();
  });
});

describe("basketInput", () => {
  const existing = existingLinesOf(basket);

  it("injects the session list into every price_basket call", () => {
    const out = basketInput("price_basket", { lines: [{ product_id: "p9", packs: 1 }], add_to_existing: true }, existing) as Record<string, unknown>;
    expect(out.existing_lines).toEqual(existing);
    expect(out.lines).toEqual([{ product_id: "p9", packs: 1 }]);
    expect(out.add_to_existing).toBe(true);
  });

  it("a model-supplied existing_lines never survives", () => {
    const invented = [{ product_id: "fake", packs: 9 }];
    expect((basketInput("price_basket", { lines: [], existing_lines: invented }, existing) as Record<string, unknown>).existing_lines).toEqual(existing);
    expect((basketInput("price_basket", { lines: [], existing_lines: invented }, null) as Record<string, unknown>).existing_lines).toBeNull();
  });

  it("without a list and without a model value the input is unchanged", () => {
    const v = { lines: [{ product_id: "p9", packs: 1 }] };
    expect(basketInput("price_basket", v, null)).toBe(v);
    expect(basketInput("price_basket", v, [])).toBe(v);
  });

  it("other tools are untouched", () => {
    const v = { query: "mleko", existing_lines: [{ product_id: "x", packs: 1 }] };
    expect(basketInput("search_products", v, existing)).toBe(v);
  });
});
