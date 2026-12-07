import { describe, expect, it } from "vitest";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { getCatalogRepository } from "@/lib/catalog/repository";
import catalog from "@/data/catalog.json";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe("S6 price_basket: SPAR plus user_card three-state and per-line spar_plus_required", () => {
  const offer = (catalog as Any).offers.find((o: Any) => o.conditions?.spPlusRequired);
  const tool = createCatalogTools(getCatalogRepository()).find((t) => t.name === "price_basket")!;
  const run = async (spPlus: boolean | null) => {
    const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-12-04", spPlus, savedProductIds: [] as string[] };
    const r: Any = await tool.run({ lines: [{ product_id: offer.productId, packs: 1, grams: 0 }] } as Any, ctx);
    return r.data;
  };
  it.each([
    [true, "yes", false],
    [false, "no", true],
    [null, "not_selected", false],
  ] as [boolean | null, string, boolean][])("spPlus %j -> user_card %s, missing %s", async (sp, card, missing) => {
    const q = ((await run(sp)).requires as Any[]).find((x) => x.kind === "spar_plus");
    expect(q.user_card).toBe(card);
    expect(q.spar_plus_missing).toBe(missing);
  });
  it("the line carries spar_plus_required", async () => {
    expect((await run(null)).lines[0].spar_plus_required).toBe(true);
  });
});
