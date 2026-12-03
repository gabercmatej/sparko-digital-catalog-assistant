// Offline retrieval probe suite for search_products. Deterministic: no network, no LLM.
// Prints a metrics table and writes JSON to os.tmpdir()/sparko-probes-latest.json so a ranking rewrite can be compared before/after.
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { fold, PROBES, type OfferFacts, type Probe, type ProbeKind } from "./v2-search-probes.cases";

/**
 * Floors (higher is better) and ceilings (lower is better) = measured value at the time the suite was written,
 * floored/ceiled to 2 decimals with a 0.01 margin. Tighten these after a ranking improvement; never loosen silently.
 */
// Floors raised after the lexical layer + knowledge-aware ranking (previous: rel@1 overall 0.84, broad 0.57).
const BASELINE = {
  relevanceAt1: { category: 0.98, lexical: 0.89, constraint: 0.99, broad: 0.9, overall: 0.94 },
  precisionAt5: { category: 0.96, lexical: 0.85, constraint: 0.98, broad: 0.88, overall: 0.92 },
  recallAt10: { category: 0.97, lexical: 0.89, constraint: 0.99, broad: 0.81, overall: 0.92 },
  exactAccuracy: 0.98,
  forbiddenViolationsMax: 0,
  zeroResultRateMax: 0.01,
  broadDiversityMin: 8.5,
};

type Row = {
  id: string;
  kind: ProbeKind;
  query: string;
  relevantTotal: number;
  top: Array<{ id: string; name: string; relevant: boolean }>;
  relevanceAt1: boolean;
  precisionAt5: number;
  recallAt10: number;
  exactHit: boolean | null;
  forbiddenViolation: boolean;
  zero: boolean;
  diversity: number;
  failed: boolean;
  reason: string;
};

const repo = getCatalogRepository();
const tools = createCatalogTools(repo);
const search = tools.find((t) => t.name === "search_products")!;
const ctx = (asOf: string): ToolContext => ({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] });

/** Relevant = predicate AND current on asOf AND respects the probe's price / banner constraint. */
function relevantSet(p: Probe): Set<string> {
  const max = p.input?.max_price_cents ?? 0;
  const banner = p.input?.banner;
  const out = new Set<string>();
  for (const v of repo.activeOffers(p.asOf)) {
    const facts: OfferFacts = { priceCents: v.offer.priceCents, catalogId: v.catalog.id, retailer: v.catalog.retailer };
    if (max > 0 && facts.priceCents > max) continue;
    if (banner && banner !== "all" && facts.retailer !== banner) continue;
    if (p.relevant(v.product, facts)) out.add(v.product.id);
  }
  return out;
}

async function runProbe(p: Probe): Promise<Row> {
  const rel = relevantSet(p);
  const raw = {
    query: p.query,
    max_price_cents: p.input?.max_price_cents ?? null,
    diet: p.input?.diet ?? null,
    exclude_terms: null,
    banner: p.input?.banner ?? null,
    include_expired: false,
    limit: 10,
    offset: 0,
  };
  const parsed = search.parse(raw);
  if (!parsed.ok) throw new Error(`probe ${p.id}: invalid input ${parsed.message}`);
  const res = await search.run(parsed.value, ctx(p.asOf));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const results: Array<{ product_id: string; name: string }> = res.ok ? ((res.data as any).results ?? []) : [];
  const ids = results.map((r) => r.product_id);
  const top = results.map((r) => ({ id: r.product_id, name: r.name, relevant: rel.has(r.product_id) }));
  const in5 = top.slice(0, 5).filter((t) => t.relevant).length;
  const in10 = top.slice(0, 10).filter((t) => t.relevant).length;
  const exactHit = p.exactIds ? ids.length > 0 && p.exactIds.includes(ids[0]) : null;
  const first = ids[0] ? repo.getProduct(ids[0]) : null;
  const forbiddenViolation = !!(p.forbiddenTop && first && p.forbiddenTop(first));
  const diversity = new Set(results.slice(0, 10).map((r) => fold(r.name).split(/\s+/)[0])).size;
  const row: Row = {
    id: p.id,
    kind: p.kind,
    query: p.query,
    relevantTotal: rel.size,
    top,
    relevanceAt1: top[0]?.relevant ?? false,
    precisionAt5: rel.size ? in5 / Math.min(5, rel.size) : 0,
    recallAt10: rel.size ? in10 / Math.min(10, rel.size) : 0,
    exactHit,
    forbiddenViolation,
    zero: results.length === 0,
    diversity,
    failed: false,
    reason: "",
  };
  const why: string[] = [];
  if (row.zero) why.push("zero results");
  else if (p.kind === "exact" ? !exactHit : !row.relevanceAt1) why.push(p.kind === "exact" ? "rank-1 is not the named variant" : "rank-1 not relevant");
  if (forbiddenViolation) why.push("forbidden variant at rank 1");
  row.failed = why.length > 0;
  row.reason = why.join("; ");
  return row;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r2 = (n: number) => Math.round(n * 100) / 100;
const KINDS: ProbeKind[] = ["category", "lexical", "exact", "constraint", "broad"];

function summarize(rows: Row[]) {
  const non = rows.filter((r) => r.kind !== "exact");
  const per = (rs: Row[]) => ({
    n: rs.length,
    relevanceAt1: r2(mean(rs.map((r) => (r.relevanceAt1 ? 1 : 0)))),
    precisionAt5: r2(mean(rs.map((r) => r.precisionAt5))),
    recallAt10: r2(mean(rs.map((r) => r.recallAt10))),
    zeroRate: r2(mean(rs.map((r) => (r.zero ? 1 : 0)))),
  });
  const byKind: Record<string, ReturnType<typeof per>> = {};
  for (const k of KINDS) byKind[k] = per(rows.filter((r) => r.kind === k));
  const exact = rows.filter((r) => r.kind === "exact");
  const broad = rows.filter((r) => r.kind === "broad");
  return {
    probes: rows.length,
    byKind,
    overallNonExact: per(non),
    overall: per(rows),
    exactAccuracy: r2(mean(exact.map((r) => (r.exactHit ? 1 : 0)))),
    forbiddenViolations: rows.filter((r) => r.forbiddenViolation).length,
    zeroResultRate: r2(mean(rows.map((r) => (r.zero ? 1 : 0)))),
    broadDiversity: r2(mean(broad.map((r) => r.diversity))),
  };
}

describe("search_products retrieval probes", () => {
  it("structural: probe ids are unique, relevant sets are non-empty and exact ids exist and are current", () => {
    expect(new Set(PROBES.map((p) => p.id)).size).toBe(PROBES.length);
    for (const p of PROBES) {
      expect(relevantSet(p).size, `${p.id}: no relevant current product on ${p.asOf}`).toBeGreaterThan(0);
      for (const id of p.exactIds ?? []) {
        expect(repo.getProduct(id), `${p.id}: unknown exact id ${id}`).not.toBeNull();
        expect(repo.getOffersForProduct(id, p.asOf).some((o) => o.status === "current"), `${p.id}: ${id} not current on ${p.asOf}`).toBe(true);
      }
    }
  });

  it("measures retrieval quality and holds the BASELINE", async () => {
    const rows: Row[] = [];
    for (const p of PROBES) rows.push(await runProbe(p));
    const m = summarize(rows);

    const pad = (s: string | number, n: number) => String(s).padEnd(n);
    const lines = [
      "",
      `search_products probes: ${m.probes} probes`,
      `${pad("kind", 12)}${pad("n", 5)}${pad("rel@1", 8)}${pad("P@5", 8)}${pad("R@10", 8)}${pad("zero", 8)}`,
      ...KINDS.map((k) => {
        const x = m.byKind[k];
        return `${pad(k, 12)}${pad(x.n, 5)}${pad(x.relevanceAt1, 8)}${pad(x.precisionAt5, 8)}${pad(x.recallAt10, 8)}${pad(x.zeroRate, 8)}`;
      }),
      `${pad("overall", 12)}${pad(m.overall.n, 5)}${pad(m.overall.relevanceAt1, 8)}${pad(m.overall.precisionAt5, 8)}${pad(m.overall.recallAt10, 8)}${pad(m.overall.zeroRate, 8)}`,
      `exact-variant accuracy: ${m.exactAccuracy}   forbidden-top violations: ${m.forbiddenViolations}   zero-result rate: ${m.zeroResultRate}   broad diversity (distinct first words in top 10): ${m.broadDiversity}`,
      "",
      "failing probes:",
      ...rows.filter((r) => r.failed).map((r) => `  ${r.id} [${r.query}] ${r.reason} -> ${r.top.slice(0, 3).map((t) => t.name).join(" | ") || "(none)"}`),
    ];
    console.log(lines.join("\n"));

    const file = path.join(os.tmpdir(), "sparko-probes-latest.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ metrics: m, rows }, null, 2));

    const k = (kind: string) => m.byKind[kind];
    for (const kind of ["category", "lexical", "constraint", "broad"] as const) {
      expect(k(kind).relevanceAt1, `relevance@1 ${kind}`).toBeGreaterThanOrEqual(BASELINE.relevanceAt1[kind]);
      expect(k(kind).precisionAt5, `P@5 ${kind}`).toBeGreaterThanOrEqual(BASELINE.precisionAt5[kind]);
      expect(k(kind).recallAt10, `R@10 ${kind}`).toBeGreaterThanOrEqual(BASELINE.recallAt10[kind]);
    }
    expect(m.overallNonExact.relevanceAt1, "relevance@1 overall").toBeGreaterThanOrEqual(BASELINE.relevanceAt1.overall);
    expect(m.overallNonExact.precisionAt5, "P@5 overall").toBeGreaterThanOrEqual(BASELINE.precisionAt5.overall);
    expect(m.overallNonExact.recallAt10, "R@10 overall").toBeGreaterThanOrEqual(BASELINE.recallAt10.overall);
    expect(m.exactAccuracy, "exact accuracy").toBeGreaterThanOrEqual(BASELINE.exactAccuracy);
    expect(m.forbiddenViolations, "forbidden-top violations").toBeLessThanOrEqual(BASELINE.forbiddenViolationsMax);
    expect(m.zeroResultRate, "zero-result rate").toBeLessThanOrEqual(BASELINE.zeroResultRateMax);
    expect(m.broadDiversity, "broad diversity").toBeGreaterThanOrEqual(BASELINE.broadDiversityMin);
  });
});
