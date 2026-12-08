// S7 recovery lead R3 (product search): runs the developer probes of ./search-r3-probes.cases.ts through the production
// search_products tool on the live dataset (current project, 7. 12. 2026). Deterministic: no network, no LLM.
// The metrics test prints per-category pass rates (Wilson 95 % CI) and the failing queries; its floor is the count
// achieved when the probes were written, so a regression turns it red while the residual list stays visible.
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { chatRepository } from "@/lib/assistant/v2/retention";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import type { SearchData, SearchResult } from "@/lib/assistant/v2/tools/searchProducts";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { DEV_AS_OF, devFold } from "./search-absent-probes.cases";
import { R3_PROBES, type Cat, type R3Probe } from "./search-r3-probes.cases";

const CATS: Cat[] = ["exact", "inflection", "brand_variant", "absent", "wrong_kind", "brez", "fuzzy_short", "dietary"];

const search = createCatalogTools().find((t) => t.name === "search_products")!;
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: DEV_AS_OF, spPlus: false, savedProductIds: [] };
const products = () => chatRepository(getCatalogRepository()).listProducts();

async function run(query: string): Promise<{ data: SearchData; rows: SearchResult[] }> {
  const parsed = search.parse({ query, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  const out = await search.run(parsed.value, ctx);
  if (!out.ok) throw new Error(`search failed: ${query}: ${JSON.stringify(out)}`);
  const data = out.data as SearchData;
  return { data, rows: [...data.results, ...(data.over_budget ?? [])] };
}

/** Wilson score interval, 95 %. */
function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}
const pct = (k: number, n: number) => {
  const [lo, hi] = wilson(k, n);
  return `${k}/${n} = ${((100 * k) / Math.max(n, 1)).toFixed(1)} % [${(100 * lo).toFixed(1)}–${(100 * hi).toFixed(1)}]`;
};

const rowName = (r: SearchResult) => devFold(`${(r as { brand?: string | null }).brand ?? ""} ${r.name}`);

/** Empty string = the probe passes; otherwise what went wrong. */
function judge(p: R3Probe, data: SearchData, rows: SearchResult[]): string {
  const confident = rows.filter((r) => r.match.confident);
  switch (p.expect) {
    case "full": {
      if (data.match_quality !== "full") return `match_quality ${data.match_quality}`;
      const hit = data.results.slice(0, 5).some((r) => r.match.confident && p.relevant!.test(rowName(r)));
      return hit ? "" : "no confident relevant row in top 5";
    }
    case "none":
      if (data.match_quality === "none" && rows.length === 0) return "";
      return confident.length === 0 && data.match_quality !== "full" ? "" : `confident: ${confident.map((r) => r.name).join(" | ") || data.match_quality}`;
    case "partial":
      if (data.match_quality !== "partial") return `match_quality ${data.match_quality}`;
      if (confident.length) return `confident row ${confident[0].name}`;
      return data.unsatisfied_terms.length ? "" : "unsatisfied_terms empty";
    case "not_full":
      return data.match_quality === "full" ? "match_quality full" : "";
  }
}

describe("R3 product-search probes: validity", () => {
  it("has at least 66 probes, at least 7 per category, no duplicate queries", () => {
    expect(R3_PROBES.length).toBeGreaterThanOrEqual(66);
    for (const c of CATS) expect(R3_PROBES.filter((p) => p.cat === c).length, c).toBeGreaterThanOrEqual(7);
    expect(new Set(R3_PROBES.map((p) => p.query)).size).toBe(R3_PROBES.length);
    for (const p of R3_PROBES) {
      if (p.expect === "full") expect(p.relevant, p.query).toBeInstanceOf(RegExp);
      if (p.expect === "none") expect(p.exists, p.query).toBeInstanceOf(RegExp);
    }
  });

  it("every none probe is verified absent: no chat-facing product IS the thing asked for", async () => {
    const names = (await products()).map((p) => devFold(p.name));
    const present = R3_PROBES.filter((p) => p.expect === "none").flatMap((p) => names.filter((n) => p.exists!.test(n)).map((n) => `${p.query} → ${n}`));
    expect(present).toEqual([]);
  });

  it("every full probe has a relevant product in the catalogs", async () => {
    const names = (await products()).map((p) => devFold(p.name));
    expect(R3_PROBES.filter((p) => p.expect === "full" && !names.some((n) => p.relevant!.test(n))).map((p) => p.query)).toEqual([]);
  });
});

describe("R3 product-search probes: metrics", () => {
  it("per-category pass rates with Wilson 95 % CI, failing queries listed", async () => {
    const byCat = new Map<Cat, { n: number; k: number }>(CATS.map((c) => [c, { n: 0, k: 0 }]));
    const failing: string[] = [];
    for (const p of R3_PROBES) {
      const { data, rows } = await run(p.query);
      const why = judge(p, data, rows);
      const s = byCat.get(p.cat)!;
      s.n++;
      if (!why) s.k++;
      else failing.push(`  [${p.cat}/${p.expect}] ${p.query} → ${data.match_quality}: ${rows[0] ? rows[0].name : "(no rows)"} (${why})`);
    }
    const lines = CATS.map((c) => `  ${c.padEnd(14)} ${pct(byCat.get(c)!.k, byCat.get(c)!.n)}`);
    const pass = [...byCat.values()].reduce((t, s) => t + s.k, 0);
    lines.push(`  ${"ALL".padEnd(14)} ${pct(pass, R3_PROBES.length)}`);
    console.log(`R3 product-search dev probes (Wilson 95 % CI):\n${lines.join("\n")}\nFailing (${failing.length}):\n${failing.join("\n")}`);
    expect(pass).toBeGreaterThanOrEqual(108);
  }, 120_000);
});
