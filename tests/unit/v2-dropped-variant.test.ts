import { describe, expect, it } from "vitest";
import type { ToolContext, ToolDefinition } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";

// R3 request 2026-12-08: when only the variant is missing ("veganski sir", "bio mleko"), dropped_terms names the
// variant, never the noun the catalogs do have, so no answer built on it can say "sira ni".
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: "2026-10-30", spPlus: false, savedProductIds: [] };
const tools = createCatalogTools() as ToolDefinition[];
type Data = { results: unknown[]; dropped_terms: { term: string; reason: string }[] };
async function search(query: string): Promise<Data> {
  const t = tools.find((x) => x.name === "search_products")!;
  const p = t.parse({ query });
  if (!p.ok) throw new Error(p.message);
  const r = (await t.run(p.value, ctx)) as { ok: boolean; data: Data };
  return r.data;
}
const noMatch = (d: Data) => d.dropped_terms.filter((x) => x.reason === "no_match").map((x) => x.term);

describe("dropped_terms: a missing variant, not the noun", () => {
  it.each([
    ["coca cola zero", "zero", ["coca", "cola"]],
    ["light jogurt", "light", ["jogurt"]],
    ["veganski sir", "veganski", ["sir"]],
  ])("%s → only the variant is missing", async (query, variant, nouns) => {
    const d = await search(query);
    expect(d.results).toEqual([]);
    expect(noMatch(d)).toContain(variant);
    for (const n of nouns) expect(noMatch(d)).not.toContain(n);
  });

  it("bio mleko: milk is never reported as missing when no row is shown", async () => {
    const d = await search("bio mleko");
    if (!d.results.length) expect(noMatch(d)).not.toContain("mleko");
  });

  it("a product the catalogs lack is still reported whole", async () => {
    expect(noMatch(await search("kaviar"))).toEqual(["kaviar"]);
  });
});
