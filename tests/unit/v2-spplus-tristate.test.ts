import { describe, expect, it } from "vitest";
import { parseBody } from "@/app/api/chat/v2/handler";
import { buildContext } from "@/lib/assistant/v2/prompt";
import { emptyState } from "@/lib/assistant/v2/state";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { getCatalogRepository } from "@/lib/catalog/repository";
import catalog from "@/data/catalog.json";

// The UI default is spPlus "unset". It must reach the model as "not selected", never as "ne" (the model then told
// users they have no card). Three states end to end: true = has card, false = no card, null = unknown.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const BODY = { conversationId: "c1", turnId: "t1", text: "Koliko stane mleko?", history: [], savedProductIds: [] };

describe("SPAR plus three-state", () => {
  it("parseBody maps yes/no/unset/missing/boolean", () => {
    expect(parseBody({ ...BODY, spPlus: "yes" })?.spPlus).toBe(true);
    expect(parseBody({ ...BODY, spPlus: true })?.spPlus).toBe(true);
    expect(parseBody({ ...BODY, spPlus: "no" })?.spPlus).toBe(false);
    expect(parseBody({ ...BODY, spPlus: false })?.spPlus).toBe(false);
    expect(parseBody({ ...BODY, spPlus: "unset" })?.spPlus).toBeNull();
    expect(parseBody({ ...BODY })?.spPlus).toBeNull();
    expect(parseBody({ ...BODY, spPlus: "garbage" })?.spPlus).toBeNull();
  });

  it("buildContext never states 'ne' for an unset card", () => {
    const base = { asOf: "2026-12-04", publications: [], nextCatalog: null, state: emptyState(), hints: [], prefetch: null };
    const line = (sp: boolean | null) => buildContext({ ...base, spPlus: sp }).split("\n").find((l) => l.startsWith("SPAR plus kartica:"));
    expect(line(true)).toBe("SPAR plus kartica: da");
    expect(line(false)).toBe("SPAR plus kartica: ne");
    const unset = line(null) ?? "";
    expect(unset).toMatch(/^SPAR plus kartica: ni izbrano/);
    expect(unset).not.toMatch(/^SPAR plus kartica: ne\b/);
  });

  it("price_basket flags spar_plus_missing only when the user said no", async () => {
    const repo = getCatalogRepository();
    const offer = (catalog as Any).offers.find((o: Any) => o.conditions?.spPlusRequired);
    expect(offer).toBeTruthy();
    const tool = createCatalogTools(repo).find((t) => t.name === "price_basket")!;
    const run = async (spPlus: boolean | null) => {
      const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-12-04", spPlus, savedProductIds: [] as string[] };
      const r: Any = await tool.run({ lines: [{ product_id: (offer as Any).productId, packs: 1, grams: 0 }] } as Any, ctx);
      return (r.data?.requires ?? []).find((q: Any) => q.kind === "spar_plus");
    };
    expect((await run(false))?.spar_plus_missing).toBe(true);
    expect((await run(true))?.spar_plus_missing).toBe(false);
    expect((await run(null))?.spar_plus_missing).toBe(false);
  });
});
