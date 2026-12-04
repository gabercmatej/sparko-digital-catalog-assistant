import { describe, expect, it } from "vitest";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { mergeBasketLines } from "@/lib/assistant/v2/tools/priceBasket";
import { scalePacks } from "@/lib/assistant/v2/tools/findRecipes";
import { getCatalogRepository } from "@/lib/catalog/repository";

// Sprint 5 Change 3: computation lives in tools as typed fields + ledger facts (basket by weight, add to the
// existing list, recipes for N persons, compare differences in cents). The model quotes; it never computes.
const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const T = (n: string) => {
  const t = tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-12-04", spPlus: false, savedProductIds: [] as string[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const MEAT = "mleto-mesano-meso-postrezno-1kg-4426"; // 9,09 EUR / kg
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 EUR / 1 l pack
const UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 EUR / 1 l pack
const PASTA = "barilla-polnozrnati-svedri-500g-4426"; // 500 g pack

describe("mergeBasketLines", () => {
  const L = (product_id: string, packs: number, grams: number | null = null) => ({ product_id, packs, grams });
  it("sums repeated ids without the add flag; existing is null", () => {
    const r = mergeBasketLines([L("a", 1), L("b", 2), L("a", 3)], [L("x", 1)], false);
    expect(r.merged.map((m) => [m.productId, m.packs, m.origin])).toEqual([
      ["a", 4, "added"],
      ["b", 2, "added"],
    ]);
    expect(r.existing).toBeNull();
  });
  it("add_to_existing puts the list first and marks both", () => {
    const r = mergeBasketLines([L("a", 1), L("c", 1)], [L("a", 2), L("b", 1)], true);
    expect(r.merged.map((m) => [m.productId, m.packs, m.origin, m.existingPacks])).toEqual([
      ["a", 3, "both", 2],
      ["b", 1, "existing", 1],
      ["c", 1, "added", 0],
    ]);
    expect(r.existing).toEqual({ applied: true, existing_line_count: 2, added_line_count: 2, reason: null });
  });
  it.each(["basket", "košarica", "Kosarica", "@seznam"])("sentinel line %j acts as add_to_existing and is not priced", (sentinel) => {
    const r = mergeBasketLines([L(sentinel, 1), L("a", 1)], [L("b", 1)], false);
    expect(r.merged.map((m) => m.productId)).toEqual(["b", "a"]);
    expect(r.existing?.applied).toBe(true);
  });
  it("sentinel without a session basket: applied false, reason no_existing_basket", () => {
    const r = mergeBasketLines([L("basket", 1), L("a", 1)], null, false);
    expect(r.merged.map((m) => m.productId)).toEqual(["a"]);
    expect(r.existing).toEqual({ applied: false, existing_line_count: 0, added_line_count: 1, reason: "no_existing_basket" });
  });
  it("weight lines are keyed apart from pack lines and their grams are summed", () => {
    const r = mergeBasketLines([L("m", 1, 500), L("m", 1), L("m", 1, 700)], null, false);
    expect(r.merged.map((m) => [m.productId, m.packs, m.grams])).toEqual([
      ["m", 1, 1200],
      ["m", 1, null],
    ]);
  });
});

describe("price_basket by weight", () => {
  it("by_weight: price per kg x grams, half up to the cent, with facts", async () => {
    const r: Any = await T("price_basket").run({ lines: [{ product_id: MEAT, packs: 1, grams: 1500 }] } as Any, ctx);
    expect(r.ok).toBe(true);
    const l = r.data.lines[0];
    expect(l.weight).toEqual({ grams: 1500, mode: "by_weight", price_per_kg_cents: 909, rounding: "half_up_to_cent" });
    expect(l.line_cents).toBe(1364); // 13,635 -> 13,64
    expect(l.packs).toBe(1);
    expect(r.data.total_cents).toBe(1364);
    expect(r.facts).toContainEqual({ kind: "quantity", productId: MEAT, amount: 1500, unit: "g" });
    expect(r.facts).toContainEqual(expect.objectContaining({ kind: "price", productId: MEAT, cents: 909, label: "unit", per: "kg" }));
  });
  it("whole_packs: fixed packs rounded up to cover the weight", async () => {
    const r: Any = await T("price_basket").run({ lines: [{ product_id: PASTA, packs: 1, grams: 1200 }] } as Any, ctx);
    expect(r.ok).toBe(true);
    const l = r.data.lines[0];
    expect(l.weight).toEqual({ grams: 1200, mode: "whole_packs", pack_grams: 500, covered_grams: 1500 });
    expect(l.packs).toBe(3);
    expect(l.line_cents).toBe(l.unit_cents * 3);
  });
  it("a volume product asked by weight is unpriced (not_sold_by_weight), never guessed", async () => {
    const r: Any = await T("price_basket").run({ lines: [{ product_id: MILK, packs: 1, grams: 500 }, { product_id: UHT, packs: 1, grams: 0 }] } as Any, ctx);
    expect(r.ok).toBe(true);
    expect(r.data.unpriced).toEqual([{ product_id: MILK, packs: 1, reason: "not_sold_by_weight" }]);
    expect(r.data.partial).toBe(true);
    expect(r.data.lines.map((l: Any) => l.product_id)).toEqual([UHT]);
    expect(r.data.lines[0].weight).toBeUndefined();
  });
});

describe("price_basket add_to_existing", () => {
  it("prices the session list together with the new lines (origin, existing_packs, facts)", async () => {
    const r: Any = await T("price_basket").run(
      { lines: [{ product_id: "basket", packs: 1, grams: 0 }, { product_id: MILK, packs: 1, grams: 0 }], budget_cents: 500, existing_lines: [{ product_id: MILK, packs: 2 }, { product_id: UHT, packs: 1 }] } as Any,
      ctx,
    );
    expect(r.ok).toBe(true);
    expect(r.data.existing).toEqual({ applied: true, existing_line_count: 2, added_line_count: 1, reason: null });
    const milk = r.data.lines.find((l: Any) => l.product_id === MILK);
    expect(milk).toMatchObject({ packs: 3, origin: "both", existing_packs: 2, line_cents: 357 });
    expect(r.data.lines.find((l: Any) => l.product_id === UHT)).toMatchObject({ packs: 1, origin: "existing" });
    expect(r.data.total_cents).toBe(357 + 99);
    expect(r.data.budget).toEqual({ budget_cents: 500, within: true, over_budget: false, over_by_cents: 0, remaining_cents: 44 });
    expect(r.facts).toContainEqual({ kind: "quantity", productId: MILK, amount: 2, unit: "pack" });
    expect(r.facts).toContainEqual({ kind: "quantity", productId: MILK, amount: 1, unit: "pack" });
  });
  it("over budget: over_by_cents and a difference fact", async () => {
    const r: Any = await T("price_basket").run({ lines: [{ product_id: MILK, packs: 3, grams: 0 }], budget_cents: 300 } as Any, ctx);
    expect(r.data.budget).toEqual({ budget_cents: 300, within: false, over_budget: true, over_by_cents: 57, remaining_cents: 0 });
    expect(r.facts).toContainEqual({ kind: "total", ref: "basket_budget", cents: 57, label: "difference" });
    expect(r.data.existing).toBeNull();
  });
  it("a lone 'basket' line without a session list is an honest error, not an invented list", async () => {
    const r: Any = await T("price_basket").run({ lines: [{ product_id: "basket", packs: 1, grams: 0 }] } as Any, ctx);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("invalid_input");
    expect(JSON.stringify(r)).toContain("no_existing_basket");
  });
});

describe("find_recipes servings", () => {
  it("scalePacks rounds up to whole packs and never below 1", () => {
    expect(scalePacks(1, 4, 8)).toBe(2);
    expect(scalePacks(1, 4, 6)).toBe(2);
    expect(scalePacks(2, 4, 6)).toBe(3);
    expect(scalePacks(1, 4, 1)).toBe(1);
    expect(scalePacks(3, 4, null)).toBe(3);
    expect(scalePacks(3, 4, 4)).toBe(3);
  });
  it("scales packs and totals for N persons; recipe default when 0", async () => {
    const base: Any = await T("find_recipes").run({ query: "kosilo", servings: 0 } as Any, ctx);
    const r8: Any = await T("find_recipes").run({ query: "kosilo", servings: 8 } as Any, ctx);
    expect(base.ok && r8.ok).toBe(true);
    const b = base.data.recipes.find((x: Any) => x.recipe_id === "kosilo-svedri-gobe-smetana");
    const s = r8.data.recipes.find((x: Any) => x.recipe_id === "kosilo-svedri-gobe-smetana");
    expect(b).toMatchObject({ servings: 4, recipe_servings: 4, scaling: null });
    expect(s).toMatchObject({ servings: 8, recipe_servings: 4, scaling: { factor: 2, rounding: "ceil_whole_packs" } });
    for (const l of s.lines) {
      expect(l.packs).toBe(scalePacks(l.recipe_packs, 4, 8));
      expect(l.line_cents).toBe(l.unit_cents * l.packs);
    }
    expect(s.total_cents).toBe(s.lines.reduce((a: number, l: Any) => a + l.line_cents, 0));
    expect(JSON.stringify(s)).not.toMatch(/leftover|remainder|ostanek/i);
    expect(r8.facts).toContainEqual({ kind: "count", ref: "kosilo-svedri-gobe-smetana:servings", value: 8 });
    expect(r8.facts).toContainEqual({ kind: "count", ref: "kosilo-svedri-gobe-smetana:recipe_servings", value: 4 });
    expect(r8.facts).toContainEqual({ kind: "total", ref: "kosilo-svedri-gobe-smetana", cents: s.total_cents, label: "total" });
  });
  it("budget is checked against the scaled total", async () => {
    const r: Any = await T("find_recipes").run({ query: "kosilo", servings: 8, max_total_cents: 1000 } as Any, ctx);
    expect(r.ok).toBe(true);
    const over = r.data.over_budget.find((x: Any) => x.recipe_id === "kosilo-svedri-gobe-smetana");
    expect(over?.total_cents).toBeGreaterThan(1000);
  });
});

describe("compare_products typed differences", () => {
  it("vs_cheapest carries pack / unit / size differences in cents and units", async () => {
    const r: Any = await T("compare_products").run({ product_ids: [MILK, UHT] } as Any, ctx);
    expect(r.ok).toBe(true);
    const [milk, uht] = r.data.products;
    expect(uht.vs_cheapest).toBeNull();
    expect(milk.vs_cheapest).toEqual({
      pack_price_difference_cents: 20,
      unit_price_difference_cents: 20,
      unit_per: "l",
      piece_price_difference_cents: null,
      pack_size_difference: { amount: 0, unit: "ml", vs_product_id: UHT },
    });
    expect(r.facts).toContainEqual({ kind: "total", ref: `pack_difference:${MILK}`, cents: 20, label: "difference" });
  });
  it("pack size difference is stated only within the same dimension", async () => {
    const r: Any = await T("compare_products").run({ product_ids: [PASTA, MILK] } as Any, ctx);
    expect(r.ok).toBe(true);
    for (const p of r.data.products) if (p.vs_cheapest) expect(p.vs_cheapest.pack_size_difference).toBeNull();
  });
});
