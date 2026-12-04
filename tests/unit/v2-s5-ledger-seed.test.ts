/**
 * Product round 2 fields reach the answer only as tool facts: compare's per-piece unit price and cheapest_by_piece
 * (P7), recipe per_person (P8). The composed answers quote them, and every amount they quote validates against a
 * ledger seeded only from the tool results.
 */
import { describe, expect, it } from "vitest";
import { composeCompare, recipeComposed } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { validateText } from "@/lib/assistant/v2/validator";
import { getCatalogRepository } from "@/lib/catalog/repository";

const ASOF = "2026-12-04";
const tools = createCatalogTools(getCatalogRepository());
const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: false, savedProductIds: [] as string[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const run = async (name: string, input: Any): Promise<Any> => tools.find((t) => t.name === name)!.run(input, ctx);

describe("ledger seeded from Product round 2 fields", () => {
  it("compare of piece goods: per-piece prices and the cheaper-per-piece line validate", async () => {
    const r = await run("compare_products", { product_ids: ["paloma-deluxe-toaletni-papir-10-1-4426", "violeta-toaletni-papir-strong-soft-mega0826"] });
    expect(r.ok).toBe(true);
    const l = new TurnLedger(ASOF);
    l.addResult(r);
    const c = composeCompare(r.data);
    expect(c.text).toMatch(/0,47 €\/kos/);
    expect(c.text).toMatch(/Na kos je cenejši .*Violeta.*0,27 €\/kos/);
    expect(validateText(c.text, l)).toEqual([]);
  });

  it("kg / l compare keeps the per-litre line", async () => {
    const r = await run("compare_products", { product_ids: ["sveze-mleko-spar-3-5-pet-1l-4426", "trajno-pomursko-mleko-3-5-1l-4426"] });
    const l = new TurnLedger(ASOF);
    l.addResult(r);
    const c = composeCompare(r.data);
    expect(c.text).not.toMatch(/\/kos/);
    expect(validateText(c.text, l)).toEqual([]);
  });

  it("recipe for 6: the tool's per-person amount is quoted and validates", async () => {
    const r = await run("find_recipes", { query: "večerja", servings: 6 });
    expect(r.ok).toBe(true);
    const d = r.data.recipes[0];
    const l = new TurnLedger(ASOF);
    l.addResult(r);
    const c = recipeComposed(d, "Predlagam recept");
    expect(c.text).toContain(`Na osebo (6):`);
    expect(validateText(c.text, l)).toEqual([]);
  });
});
