// Search-quality harness (S8 Lead 3 / W2). Runs the production search_products tool over a FROZEN labelled query set
// and prints AGGREGATES per class and overall. Deterministic, no network, no LLM.
//
//   npx tsx evals/v2/search-quality/run.ts --set tuning|heldback [--json <outside-repo>.json] [--verbose] [--as-of YYYY-MM-DD] [--limit N]
//
// Wiring: createCatalogTools() -> search_products, default (retention-aware) repository, ToolContext as in
// evals/v2/search-fresh.ts, wrapped in legacySurfaceContext() = the output shape the production model sees.
// Default as-of = the set file's `asOf`; default limit = 8, the production default (S8 wave 2; wave-1 numbers used 10).
// --verbose prints per-query rows (use ONLY on the tuning set). --json writes full rows (refused inside the repo).
//
// Metrics (per class and overall; n = queries counted):
//   top1            share of PRESENT queries (expectedIds non-empty) whose first result is in expectedIds.
//   hit@3 / hit@5   share of present queries with at least one expectedId among the first 3 / 5 results.
//   MRR@10          mean over present queries of 1/rank of the first expectedId within the returned results (0 if none; at most limit).
//   wrongKind@3     share of queries with non-empty wrongKindIds where any wrongKindId is in the first 3 results.
//   absentFalseConf share of ABSENT queries (cls "absent") that return a confident wrong answer: results non-empty AND
//                   not_in_catalog=false AND the top-1 row has match.unmatched empty (it claims to satisfy every query
//                   term). absentNonEmpty = share of absent queries returning any row at all (looser, includes hedged rows).
//   emptyPresent    share of present queries that return zero results.
//   latency         mean / p95 ms per query, each query timed best-of-3 (min of 3 runs).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolContext } from "../../../src/lib/assistant/v2/contracts";
import { createCatalogTools } from "../../../src/lib/assistant/v2/tools";
import { legacySurfaceContext } from "../../../src/lib/assistant/v2/tools/common";
import { argValue, writeOutsideRepo } from "../io";

type Item = { id: string; query: string; cls: string; expectedIds: string[]; wrongKindIds: string[]; note: string };
type SetFile = { asOf: string; catalogVersion: string; items: Item[] };
type Row = {
  id: string; query: string; cls: string; present: boolean; ids: string[]; names: string[];
  top1: boolean; hit3: boolean; hit5: boolean; rr: number; wrong3: boolean | null;
  empty: boolean; notInCatalog: boolean | null; falseConf: boolean; nonEmpty: boolean; ms: number;
};

const pct = (n: number, d: number) => (d === 0 ? "  n/a" : `${((100 * n) / d).toFixed(1).padStart(5)}`);
const num = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const p95 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] : 0; };

function agg(rs: Row[]) {
  const present = rs.filter((r) => r.present);
  const absent = rs.filter((r) => r.cls === "absent");
  const wk = rs.filter((r) => r.wrong3 !== null);
  return {
    n: rs.length, nPresent: present.length, nAbsent: absent.length, nWrongKind: wk.length,
    top1: present.filter((r) => r.top1).length, hit3: present.filter((r) => r.hit3).length, hit5: present.filter((r) => r.hit5).length,
    mrr10: present.length ? num(present.map((r) => r.rr)) / present.length : null,
    wrong3: wk.filter((r) => r.wrong3).length,
    falseConf: absent.filter((r) => r.falseConf).length, nonEmptyAbsent: absent.filter((r) => r.nonEmpty).length,
    emptyPresent: present.filter((r) => r.empty).length,
    meanMs: rs.length ? num(rs.map((r) => r.ms)) / rs.length : 0, p95Ms: p95(rs.map((r) => r.ms)),
  };
}
const line = (label: string, a: ReturnType<typeof agg>) =>
  `${label.padEnd(17)} n=${String(a.n).padStart(3)} | top1 ${pct(a.top1, a.nPresent)} hit@3 ${pct(a.hit3, a.nPresent)} hit@5 ${pct(a.hit5, a.nPresent)} ` +
  `MRR@10 ${a.mrr10 === null ? " n/a" : a.mrr10.toFixed(3)} | wrongKind@3 ${pct(a.wrong3, a.nWrongKind)} (${a.wrong3}/${a.nWrongKind}) ` +
  `absentFalseConf ${pct(a.falseConf, a.nAbsent)} (${a.falseConf}/${a.nAbsent}) absentNonEmpty ${pct(a.nonEmptyAbsent, a.nAbsent)} ` +
  `emptyPresent ${pct(a.emptyPresent, a.nPresent)} | ${a.meanMs.toFixed(2)}ms mean ${a.p95Ms.toFixed(2)}ms p95`;

async function main(argv: string[]): Promise<number> {
  const which = argValue(argv, "--set");
  if (which !== "tuning" && which !== "heldback") {
    console.error("usage: --set tuning|heldback [--json <outside-repo>.json] [--verbose] [--as-of YYYY-MM-DD] [--limit N]");
    return 2;
  }
  const verbose = argv.includes("--verbose");
  if (verbose && which === "heldback") {
    console.error("refusing --verbose on the held-back set (aggregates only)");
    return 2;
  }
  const set: SetFile = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), `${which}.json`), "utf8"));
  const asOf = argValue(argv, "--as-of") ?? set.asOf;
  const limit = Number(argValue(argv, "--limit") ?? 8);
  const jsonOut = argValue(argv, "--json");
  const search = createCatalogTools().find((t) => t.name === "search_products");
  if (!search) throw new Error("search_products tool not found");
  const ctx = legacySurfaceContext({ userId: "u", conversationId: "c", turnId: "t", asOf, spPlus: false, savedProductIds: [] } satisfies ToolContext);

  const rows: Row[] = [];
  for (const it of set.items) {
    const parsed = search.parse({ query: it.query, limit, offset: 0 });
    if (!parsed.ok) throw new Error(`item ${it.id}: invalid input`);
    let best = Infinity;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any = null;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      const res = await search.run(parsed.value, ctx);
      best = Math.min(best, performance.now() - t0);
      data = res.ok ? res.data : null;
    }
    const results: { product_id: string; name?: string; match?: { unmatched?: string[] } }[] = data?.results ?? [];
    const ids = results.map((r) => r.product_id);
    const want = new Set(it.expectedIds);
    const bad = new Set(it.wrongKindIds);
    const present = want.size > 0;
    const rank = ids.findIndex((x) => want.has(x));
    const notInCatalog = typeof data?.not_in_catalog === "boolean" ? (data.not_in_catalog as boolean) : null;
    const top = results[0];
    rows.push({
      id: it.id, query: it.query, cls: it.cls, present, ids, names: results.map((r) => r.name ?? r.product_id),
      top1: present && ids.length > 0 && want.has(ids[0]),
      hit3: present && ids.slice(0, 3).some((x) => want.has(x)),
      hit5: present && ids.slice(0, 5).some((x) => want.has(x)),
      rr: present && rank >= 0 && rank < 10 ? 1 / (rank + 1) : 0,
      wrong3: bad.size ? ids.slice(0, 3).some((x) => bad.has(x)) : null,
      empty: ids.length === 0, notInCatalog,
      nonEmpty: ids.length > 0,
      falseConf: it.cls === "absent" && ids.length > 0 && notInCatalog !== true && (top?.match?.unmatched ?? []).length === 0,
      ms: best,
    });
  }

  const classes = [...new Set(rows.map((r) => r.cls))].sort();
  console.log(`set=${which} asOf=${asOf} limit=${limit} catalogVersion=${set.catalogVersion} items=${rows.length} (surface=legacy, latency best-of-3)`);
  console.log(line("OVERALL", agg(rows)));
  for (const c of classes) console.log(line(c, agg(rows.filter((r) => r.cls === c))));
  if (verbose) {
    console.log("\nper-query (tuning only): id | cls | query | expected-in@rank | wrong@3 | top-3");
    for (const r of rows) {
      const it = set.items.find((i) => i.id === r.id)!;
      const rank = r.ids.findIndex((x) => it.expectedIds.includes(x));
      const tag = !r.present ? (r.falseConf ? "ABSENT-FALSECONF" : r.nonEmpty ? "absent-nonempty" : "absent-ok") : rank >= 0 ? `hit@${rank + 1}` : "MISS";
      console.log(`${r.id} | ${r.cls} | "${r.query}" | ${tag}${r.wrong3 ? " | WRONGKIND@3" : ""} | ${r.names.slice(0, 3).join(" ; ") || "(empty)"}`);
    }
  }
  if (jsonOut) writeOutsideRepo(jsonOut, { set: which, asOf, limit, overall: agg(rows), perClass: Object.fromEntries(classes.map((c) => [c, agg(rows.filter((r) => r.cls === c))])), rows });
  return 0;
}

main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
