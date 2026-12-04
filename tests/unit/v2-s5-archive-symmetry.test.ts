import { describe, expect, it } from "vitest";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { categoryContent } from "@/lib/assistant/v2/tools/activeOffers";
import { getCatalogRepository } from "@/lib/catalog/repository";

// Sprint 5 Change 5: archive symmetry. Every tool that prices products marks rows from an expired (archive) catalog
// with archived: true, and category aliases like "vse" / "ta teden" mean "no category" instead of invalid_input.
const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const T = (n: string) => {
  const t = tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const ctx = (asOf: string) => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] as string[] });
const ARCHIVE = "2026-12-04";
const CURRENT = "2026-10-29";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("categoryContent", () => {
  it.each(["all", "vse", "*", "", "  ", "ta teden", "this week", "akcije", "vse akcije ta teden", "Vse"])("%j means no category", (c) => {
    expect(categoryContent(c)).toBeNull();
  });
  it("keeps a real category word", () => {
    // Folded; framing words ("izdelki", "akcije", "ta teden") are dropped.
    expect(categoryContent("mlečni izdelki")).toBe("mlecni");
    expect(categoryContent("sadje ta teden")).toBe("sadje");
    expect(categoryContent("akcije sir")).toBe("sir");
  });
});

describe("get_active_offers category aliases", () => {
  for (const asOf of [ARCHIVE, CURRENT]) {
    it.each(["all", "vse", "*", "", "ta teden", "this week", "akcije"])(`${asOf}: %j is ok, not invalid_input`, async (category) => {
      const r: Any = await T("get_active_offers").run({ category } as Any, ctx(asOf));
      expect(r.ok).toBe(true);
    });
  }
  it("an unknown category points the model to search_products", async () => {
    const r: Any = await T("get_active_offers").run({ category: "čokolada" } as Any, ctx(ARCHIVE));
    expect(r.ok).toBe(false);
    expect(r.code).toBe("invalid_input");
    expect(JSON.stringify(r)).toContain("use_search");
  });
});

async function runAll(asOf: string) {
  const s: Any = await T("search_products").run({ query: "mleko", limit: 5 } as Any, ctx(asOf));
  expect(s.ok).toBe(true);
  const ids: string[] = s.data.results.map((r: Any) => r.product_id);
  const basket: Any = await T("price_basket").run({ lines: [{ product_id: ids[0], packs: 2 }], budget_cents: 0, servings: 0 } as Any, ctx(asOf));
  const compare: Any = await T("compare_products").run({ product_ids: ids.slice(0, 2) } as Any, ctx(asOf));
  const alts: Any = await T("find_alternatives").run({ product_id: ids[0], mode: "cheaper", limit: 3 } as Any, ctx(asOf));
  const recipes: Any = await T("find_recipes").run({ query: "kosilo" } as Any, ctx(asOf));
  return { s, basket, compare, alts, recipes };
}

describe("archived marker on every pricing tool", () => {
  it(`${ARCHIVE} (archive mode): rows carry archived: true`, async () => {
    const { s, basket, compare, alts, recipes } = await runAll(ARCHIVE);
    expect(s.catalogMode).toBe("archive");
    expect(s.data.results.every((r: Any) => r.archived === true)).toBe(true);
    expect(basket.ok).toBe(true);
    expect(basket.data.lines.every((l: Any) => l.archived === true)).toBe(true);
    expect(compare.ok).toBe(true);
    expect(compare.data.products.filter((p: Any) => p.archived === true).length).toBeGreaterThanOrEqual(2);
    if (alts.ok && alts.data.results.length) expect(alts.data.results.every((a: Any) => a.archived === true)).toBe(true);
    expect(recipes.ok).toBe(true);
    for (const r of recipes.data.recipes) {
      expect(r.archived).toBe(true);
      expect(r.lines.every((l: Any) => l.archived === true)).toBe(true);
    }
  });

  it(`${CURRENT} (current catalog): no row is archived`, async () => {
    const all = await runAll(CURRENT);
    expect(all.s.catalogMode).toBe("current");
    expect(JSON.stringify(all)).not.toContain('"archived":true');
  });
});
