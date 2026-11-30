import { describe, expect, it } from "vitest";
import type { ToolContext, ToolErr, ToolOk, ToolResult } from "@/lib/assistant/v2/contracts";
import { CATALOG_TOOLS, createCatalogTools } from "@/lib/assistant/v2/tools";
import { findRecipesSpec, type RecipesData } from "@/lib/assistant/v2/tools/findRecipes";
import { countUnions, registryUnionCount, STRICT_UNION_BUDGET, strictSchemaProblems } from "@/lib/assistant/v2/tools/schema";

const ctx = (asOf: string): ToolContext => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] });
const tools = createCatalogTools();
const tool = tools.find((t) => t.name === "find_recipes")!;

async function run(raw: unknown, asOf = "2026-10-30"): Promise<ToolResult<RecipesData>> {
  return (await tool.run(raw, ctx(asOf))) as ToolResult<RecipesData>;
}
function okRes(r: ToolResult<RecipesData>): ToolOk<RecipesData> {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.message}`);
  return r;
}
function errRes(r: ToolResult<RecipesData>): ToolErr {
  if (r.ok) throw new Error("expected error");
  return r;
}

describe("V2 find_recipes: schema", () => {
  it("is registered, strict-compatible and adds no unions", () => {
    expect(tool).toBeDefined();
    expect(strictSchemaProblems(findRecipesSpec.inputSchema)).toEqual([]);
    expect(countUnions(findRecipesSpec.inputSchema)).toBe(0);
    expect(registryUnionCount(CATALOG_TOOLS)).toBeLessThanOrEqual(STRICT_UNION_BUDGET);
    expect(registryUnionCount(CATALOG_TOOLS)).toBe(0);
  });

  it("rejects unknown keys and negative budgets", async () => {
    expect(errRes(await run({ query: "večerja", max_total_cents: 0, extra: 1 })).code).toBe("invalid_input");
    expect(errRes(await run({ query: "večerja", max_total_cents: -5 })).code).toBe("invalid_input");
  });
});

describe("V2 find_recipes: real catalog (asOf 2026-10-30)", () => {
  it("matches dinner / lunch / breakfast by meal kind", async () => {
    expect(okRes(await run({ query: "Kaj naj skuham za večerjo?", max_total_cents: 0 })).data.recipes.map((r) => r.kind)).toEqual(["dinner"]);
    expect(okRes(await run({ query: "ideja za kosilo", max_total_cents: 0 })).data.recipes[0].recipe_id).toBe("kosilo-svedri-gobe-smetana");
    expect(okRes(await run({ query: "zajtrk", max_total_cents: 0 })).data.recipes[0].recipe_id).toBe("zajtrk-jogurt-maline-musli");
  });

  it("prices in whole packs and the totals add up from the lines", async () => {
    const r = okRes(await run({ query: "kosilo", max_total_cents: 0 }));
    const d = r.data.recipes[0];
    expect(d.lines.find((l) => l.product_id.includes("gobe"))?.packs).toBe(2);
    expect(d.total_cents).toBe(d.lines.reduce((a, l) => a + l.line_cents, 0));
    for (const l of d.lines) expect(l.line_cents).toBe(l.unit_cents * l.packs);
    if (d.regular_total_cents !== null) expect(d.savings_cents).toBe(d.regular_total_cents - d.total_cents);
    expect(d.within_budget).toBeNull();
    // Facts: recipe total, line totals, unit prices and validity dates are ledger facts; ids are returned.
    expect(r.facts).toContainEqual({ kind: "total", ref: d.recipe_id, cents: d.total_cents, label: "total" });
    for (const l of d.lines) {
      expect(r.facts).toContainEqual({ kind: "total", ref: l.product_id, cents: l.line_cents, label: "line" });
      expect(r.facts).toContainEqual(expect.objectContaining({ kind: "price", productId: l.product_id, cents: l.unit_cents, label: "price" }));
      expect(r.facts).toContainEqual({ kind: "date", ref: l.offer_id, iso: l.valid_to, label: "valid_to" });
    }
    expect(r.productIds).toEqual(expect.arrayContaining(d.lines.map((l) => l.product_id)));
    expect(r.offerIds).toEqual(expect.arrayContaining(d.lines.map((l) => l.offer_id)));
  });

  it("budget: within -> difference fact; below every total -> over_budget, not a silent pass", async () => {
    const all = okRes(await run({ query: "večerja", max_total_cents: 0 })).data.recipes[0];
    const within = okRes(await run({ query: "večerja", max_total_cents: all.total_cents + 100 }));
    expect(within.data.recipes[0].within_budget).toBe(true);
    expect(within.facts).toContainEqual({ kind: "total", ref: all.recipe_id, cents: 100, label: "difference" });
    expect(within.facts).toContainEqual({ kind: "total", ref: "recipe_budget", cents: all.total_cents + 100, label: "budget" });
    const tight = okRes(await run({ query: "večerja", max_total_cents: 100 }));
    expect(tight.data.recipes).toEqual([]);
    expect(tight.data.over_budget[0]).toMatchObject({ recipe_id: all.recipe_id, total_cents: all.total_cents });
  });

  it("null and 0 budgets both mean no budget", async () => {
    const a = okRes(await run({ query: "zajtrk", max_total_cents: 0 }));
    const b = okRes(await run({ query: "zajtrk", max_total_cents: null }));
    const c = okRes(await run({ query: "zajtrk" }));
    expect(b.data).toEqual(a.data);
    expect(c.data).toEqual(a.data);
  });

  it("only current offers: outside the 4426 window nothing is offered", async () => {
    const r = errRes(await run({ query: "večerja", max_total_cents: 0 }, "2026-11-20"));
    expect(r.code).toBe("not_found");
    expect((r.hint as { unavailable_count: number }).unavailable_count).toBeGreaterThan(0);
  });

  it("unrelated query -> not_found", async () => {
    expect(errRes(await run({ query: "pralni prašek", max_total_cents: 0 })).code).toBe("not_found");
  });
});
