/**
 * Knowledge coverage gate on the LIVE dataset (src/data), not the v3.1 fixture alias (R3 W1: 0/763 before S7).
 * Every live and historical product has exactly one knowledge entry, and the committed file is what the builder
 * produces from the committed data (no stale knowledge after a data swap).
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { data, historical } from "@/lib/catalog";
import { allKnowledge, getKnowledge, knowledgeStats } from "@/lib/catalog/knowledge";
import { buildKnowledge, serializeKnowledge } from "../../scripts/catalog/build-knowledge";

const dir = path.join(process.cwd(), "src", "data");
const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));

describe("product knowledge (live data)", () => {
  it("covers 100 % of live products", () => {
    const missing = data.products.filter((p) => !getKnowledge(p.id)).map((p) => p.id);
    expect(missing).toEqual([]);
  });

  it("covers 100 % of historical products", () => {
    const missing = historical.products.filter((p) => !getKnowledge(p.id)).map((p) => p.id);
    expect(missing).toEqual([]);
  });

  it("has no orphan entries and consistent stats", () => {
    const ids = new Set([...data.products, ...historical.products].map((p) => p.id));
    const orphans = Object.keys(allKnowledge()).filter((id) => !ids.has(id));
    expect(orphans).toEqual([]);
    expect(knowledgeStats().products).toBe(ids.size);
  });

  it("matches the identity key of its product", () => {
    for (const p of [...data.products, ...historical.products]) expect(getKnowledge(p.id)?.identityKey).toBe(p.identityKey);
  });

  it("is exactly what the builder produces from the committed data", () => {
    const hist = fs.existsSync(path.join(dir, "historical-sources.json")) ? read("historical-sources.json") : undefined;
    const rebuilt = serializeKnowledge(buildKnowledge(read("catalog.json"), read("historical.json"), read("catalog-sources.json"), hist));
    expect(rebuilt === fs.readFileSync(path.join(dir, "product-knowledge.json"), "utf8")).toBe(true);
  });
});
