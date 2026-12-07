// Live search probe suite (S7 P5 / R3 acceptance): production wiring (createCatalogTools() → retention-aware chat
// repository) over the live dataset on 2026-12-07. Deterministic: no network, no LLM.
// Prints the metrics; with SPARKO_PROBE_LOG=<file> also writes the full per-probe report there.
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { chatRepository } from "@/lib/assistant/v2/retention";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { AS_OF, fold, PROBES, type Probe } from "./search-probe.cases";

/** R3 acceptance targets. */
const TARGET = { recallAt5: 0.9, absentFpRate: 0.1, expiredAboveCurrent: 0, sizeFirstViolations: 0, spuriousDidYouMean: 0, p95Ms: 20 };

type Outcome = "HIT" | "NOISY" | "EMPTY" | "WRONG" | "FP" | "OK-EMPTY";
type Res = { product_id: string; name: string; pack: string; offer: { status: string }; match: { matched: string[]; fuzzy: string[]; variant_match: string; score: number } };
type Row = {
  id: string;
  query: string;
  kind: Probe["kind"];
  blind: boolean;
  outcome: Outcome;
  relevantTotal: number;
  expiredAboveCurrent: number;
  sizeFirstViolation: boolean;
  didYouMean: string | null;
  ms: number;
  top: string[];
};

const repo = getCatalogRepository();
const search = createCatalogTools().find((t) => t.name === "search_products")!;
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: AS_OF, spPlus: false, savedProductIds: [] };

const chat = chatRepository(repo);
const currentIds = new Set(repo.activeOffers(AS_OF).map((v) => v.product.id));
/** Every product the chat can show (retention-aware: current and retained expired catalogs). */
const chatProducts = () => chat.listProducts();

/** Relevant products: the predicate over every catalog product; "current" ones have an offer valid on AS_OF. */
function relevance(p: Probe, all: readonly { id: string; name: string; packSize: string }[]) {
  const rel = all.filter((x) => p.relevant(x as never));
  const relCurrent = rel.filter((x) => currentIds.has(x.id));
  return { rel: new Set(rel.map((x) => x.id)), relCurrent: new Set(relCurrent.map((x) => x.id)), relPack: rel.filter((x) => p.pack?.test(fold(x.packSize))) };
}

/**
 * Match band as far as the response shows it: same variant match, matched and typo-matched term counts. The tool's
 * band also splits direct from prefix word matches, which only shows in the score, so a pair counts as a violation
 * when the worse-status row ranks above a row of the same band that scores at least as high.
 */
const band = (r: Res) => `${r.match.variant_match}|${r.match.matched.length}|${r.match.fuzzy.length}`;
const STATUS_RANK: Record<string, number> = { current: 0, upcoming: 1, expired: 2 };

async function runProbe(p: Probe, all: Parameters<typeof relevance>[1]): Promise<Row> {
  const parsed = search.parse({ query: p.query, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(`probe ${p.id}: invalid input`);
  const t0 = performance.now();
  const res = await search.run(parsed.value, ctx);
  const ms = performance.now() - t0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = res.ok ? (res.data as any) : null;
  const results: Res[] = data?.results ?? [];
  const top5 = results.slice(0, 5);
  const { rel, relCurrent, relPack } = relevance(p, all);

  let outcome: Outcome;
  if (p.kind === "absent") outcome = results.length ? "FP" : "OK-EMPTY";
  else if (!results.length) outcome = "EMPTY";
  else {
    const want = relCurrent.size ? relCurrent : rel;
    const hit = top5.some((r) => want.has(r.product_id));
    outcome = !hit ? "WRONG" : want.has(results[0].product_id) ? "HIT" : "NOISY";
  }

  let expiredAboveCurrent = 0;
  for (let i = 0; i < results.length; i++)
    for (let j = i + 1; j < results.length; j++)
      if (
        band(results[i]) === band(results[j]) &&
        results[i].match.score <= results[j].match.score &&
        STATUS_RANK[results[i].offer.status] > STATUS_RANK[results[j].offer.status]
      )
        expiredAboveCurrent++;

  let sizeFirstViolation = false;
  if (p.kind === "size" && results.length) {
    const packCurrent = relPack.filter((x) => currentIds.has(x.id));
    const want = new Set((packCurrent.length ? packCurrent : relPack).map((x) => x.id));
    sizeFirstViolation = want.size > 0 && !want.has(results[0].product_id);
  }

  return {
    id: p.id,
    query: p.query,
    kind: p.kind,
    blind: p.blind,
    outcome,
    relevantTotal: rel.size,
    expiredAboveCurrent,
    sizeFirstViolation,
    didYouMean: data?.did_you_mean ?? null,
    ms,
    top: results.slice(0, 5).map((r) => `${rel.has(r.product_id) ? "+" : "-"}${r.name} [${r.pack}]${r.offer.status === "current" ? "" : ` (${r.offer.status})`}`),
  };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)];
};

describe("search probe set (live data, production wiring)", () => {
  it("structure: ≥150 unique probes, ≥40 blind, every present/size probe has a relevant product", async () => {
    const all = await chatProducts();
    expect(new Set(PROBES.map((p) => p.id)).size).toBe(PROBES.length);
    expect(PROBES.length).toBeGreaterThanOrEqual(150);
    expect(PROBES.filter((p) => p.blind).length).toBeGreaterThanOrEqual(40);
    const empty = PROBES.filter((p) => p.kind !== "absent" && relevance(p, all).rel.size === 0).map((p) => p.id);
    expect(empty).toEqual([]);
  });

  /** Wilson score interval (95 %) for k successes out of n. */
  const wilson = (k: number, n: number) => {
    if (n === 0) return { k, n, lo: 0, hi: 0 };
    const z = 1.96;
    const p = k / n;
    const d = 1 + (z * z) / n;
    const c = (p + (z * z) / (2 * n)) / d;
    const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
    return { k, n, lo: r3(Math.max(0, c - h)), hi: r3(Math.min(1, c + h)) };
  };

  it("measures recall@5, absent FP, status order, size-first, did_you_mean and latency", async () => {
    const all = await chatProducts();
    for (const p of PROBES.slice(0, 20)) await runProbe(p, all); // warm caches
    const rows: Row[] = [];
    for (const p of PROBES) rows.push(await runProbe(p, all));
    const times: number[] = [];
    for (let k = 0; k < 3; k++) for (const p of PROBES) times.push((await runProbe(p, all)).ms);

    const present = rows.filter((r) => r.kind !== "absent");
    const absent = rows.filter((r) => r.kind === "absent");
    const blind = present.filter((r) => r.blind);
    const recall = (rs: Row[]) => r3(rs.filter((r) => r.outcome === "HIT" || r.outcome === "NOISY").length / Math.max(1, rs.length));
    const m = {
      probes: rows.length,
      blind: rows.filter((r) => r.blind).length,
      recallAt5: recall(present),
      recallAt5Blind: recall(blind),
      hitAt1: r3(present.filter((r) => r.outcome === "HIT").length / present.length),
      absentFpRate: r3(absent.filter((r) => r.outcome === "FP").length / absent.length),
      expiredAboveCurrent: rows.reduce((a, r) => a + r.expiredAboveCurrent, 0),
      sizeFirstViolations: rows.filter((r) => r.sizeFirstViolation).length,
      spuriousDidYouMean: rows.filter((r) => !r.blind && r.didYouMean !== null).length,
      p95Ms: r3(p95(times)),
      /** Counts + Wilson 95 % intervals (L5 audit): hits / n at k = 5. */
      ci: {
        recallAt5: wilson(present.filter((r) => r.outcome === "HIT" || r.outcome === "NOISY").length, present.length),
        recallAt5Blind: wilson(blind.filter((r) => r.outcome === "HIT" || r.outcome === "NOISY").length, blind.length),
        absentFp: wilson(absent.filter((r) => r.outcome === "FP").length, absent.length),
      },
      outcomes: Object.fromEntries(["HIT", "NOISY", "EMPTY", "WRONG", "FP", "OK-EMPTY"].map((o) => [o, rows.filter((r) => r.outcome === o).length])),
    };
    const bad = rows.filter((r) => !["HIT", "OK-EMPTY"].includes(r.outcome) || r.expiredAboveCurrent || r.sizeFirstViolation || (!r.blind && r.didYouMean));
    const report = [
      `search probes ${AS_OF}: ${JSON.stringify(m)}`,
      "",
      "probes not clean:",
      ...bad.map(
        (r) =>
          `  ${r.outcome.padEnd(8)} ${r.id} [${r.query}]${r.blind ? " (blind)" : ""}${r.expiredAboveCurrent ? ` expired>current=${r.expiredAboveCurrent}` : ""}${r.sizeFirstViolation ? " SIZE-FIRST" : ""}${r.didYouMean ? ` dym=${r.didYouMean}` : ""} rel=${r.relevantTotal} -> ${r.top.join(" | ") || "(none)"}`,
      ),
    ].join("\n");
    console.log(report);
    if (process.env.SPARKO_PROBE_LOG) {
      const full = rows.map((r) => `${r.outcome.padEnd(8)} ${r.id} [${r.query}] ${r.ms.toFixed(1)}ms -> ${r.top.join(" | ") || "(none)"}`);
      writeFileSync(process.env.SPARKO_PROBE_LOG, `${report}\n\nall probes:\n${full.join("\n")}\n`);
    }

    expect(m.recallAt5, "recall@5").toBeGreaterThanOrEqual(TARGET.recallAt5);
    expect(m.absentFpRate, "absent FP rate").toBeLessThanOrEqual(TARGET.absentFpRate);
    expect(m.expiredAboveCurrent, "expired above current (same band)").toBe(TARGET.expiredAboveCurrent);
    expect(m.sizeFirstViolations, "size-first violations").toBe(TARGET.sizeFirstViolations);
    expect(m.spuriousDidYouMean, "did_you_mean on correct input").toBe(TARGET.spuriousDidYouMean);
    // The 20 ms budget is a quiet-machine number; a loaded parallel run only guards against a gross regression.
    // SPARKO_PERF_STRICT=1 (run this file alone) enforces the budget itself.
    expect(m.p95Ms, "p95 ms").toBeLessThanOrEqual(process.env.SPARKO_PERF_STRICT === "1" ? TARGET.p95Ms : TARGET.p95Ms * 10);
  }, 60_000);
});
