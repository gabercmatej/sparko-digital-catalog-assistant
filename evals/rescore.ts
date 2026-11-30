/**
 * Re-scores stored eval results with the current scorer (no API calls).
 *   npx tsx evals/rescore.ts evals/results/<file>.json [...more]
 * Prints old vs new metrics; does not modify the stored files.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { aggregate, scoreCase } from "./score";
import type { CaseRun, EvalCase } from "./lib/types";

function loadCases(set: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(resolve(__dirname, "cases", `${set}.json`), "utf8"));
  return Array.isArray(raw) ? raw : raw.cases;
}

const keys = ["passRate", "accuracy", "relevance", "factualReliability", "contextRetention", "hardFailCount"] as const;
const f = (k: string, v: number | null | undefined) => (v == null ? "n/a" : k === "hardFailCount" ? String(v) : (v * 100).toFixed(1));

for (const file of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(resolve(file), "utf8"));
  const cases = loadCases(r.meta.set);
  const byId = new Map(cases.map((c) => [c.id, c]));
  const runs: CaseRun[] = r.runs;
  const used = runs.map((x) => byId.get(x.caseId)!).filter(Boolean);
  const scores = runs.flatMap((run) => (byId.get(run.caseId) ? scoreCase(byId.get(run.caseId)!, run) : []));
  const m = aggregate(used, runs, scores) as unknown as Record<string, number | null>;
  const unv = scores.flatMap((s) => s.unverifiedNumbers.map((n) => `${s.caseId}#${s.turn} ${n}`));
  console.log(`\n## ${file.split(/[\/]/).pop()} (${r.meta.engine} ${r.meta.live ? r.meta.model : "det"})`);
  for (const k of keys) console.log(`  ${k.padEnd(20)} ${f(k, r.metrics[k]).padStart(6)} -> ${f(k, m[k]).padStart(6)}`);
  console.log(`  unverified left: ${unv.length}${unv.length ? " | " + unv.slice(0, 12).join("; ") : ""}`);
}
