/**
 * Re-scores stored eval results with the current scorer (no API calls).
 *   npx tsx evals/rescore.ts [--cases <file.json>] [--audit] evals/results/<file>.json [...more]
 * Prints stored vs re-scored metrics; does not modify the stored files.
 * Cases come from evals/cases/<meta.set>.json unless --cases (or meta.casesFile) names a file.
 * --audit lists every critical failure and unverified number per case.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { aggregate, scoreCase } from "./score";
import type { CaseRun, EvalCase } from "./lib/types";

function loadCasesFile(file: string): EvalCase[] {
  const raw = JSON.parse(readFileSync(resolve(file), "utf8"));
  return Array.isArray(raw) ? raw : raw.cases;
}

const args = process.argv.slice(2);
let casesOverride: string | null = null;
let audit = false;
const files: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--cases") casesOverride = args[++i];
  else if (args[i] === "--audit") audit = true;
  else files.push(args[i]);
}

const keys = [
  "passRate", "taskCompletion", "accuracy", "retrievalRelevance", "exactVariantAccuracy", "relevance", "factualReliability",
  "priceCorrectness", "contextRetention", "toolCorrectness", "hardFailCount",
] as const;
const f = (k: string, v: number | null | undefined) => (v == null ? "n/a" : k === "hardFailCount" ? String(v) : (v * 100).toFixed(1));

for (const file of files) {
  const r = JSON.parse(readFileSync(resolve(file), "utf8"));
  if (r.meta?.clock || (r.meta?.scoringProfile && r.meta.scoringProfile !== "dev")) {
    // A replay ran the turns at another clock; scoring it with the dev assertions would mix the two profiles.
    console.log(`\n## ${file.split(/[\\/]/).pop()}: skipped (replay run, profile ${r.meta.scoringProfile ?? "?"}, clock ${r.meta.clock}); not a dev result`);
    continue;
  }
  const casesFile = casesOverride ?? (r.meta.casesFile && existsSync(r.meta.casesFile) ? r.meta.casesFile : resolve(__dirname, "cases", `${r.meta.set}.json`));
  const cases = loadCasesFile(casesFile);
  const byId = new Map(cases.map((c) => [c.id, c]));
  const runs: CaseRun[] = r.runs;
  const used = runs.map((x) => byId.get(x.caseId)!).filter(Boolean);
  const scores = runs.flatMap((run) => (byId.get(run.caseId) ? scoreCase(byId.get(run.caseId)!, run) : []));
  const m = aggregate(used, runs, scores) as unknown as Record<string, number | null>;
  const unv = scores.flatMap((s) => s.unverifiedNumbers.map((n) => `${s.caseId}#${s.turn} ${n}`));
  console.log(`\n## ${file.split(/[\\/]/).pop()} (${r.meta.engine} ${r.meta.live ? r.meta.model : "det"}; ${scores.length} turns)`);
  for (const k of keys) console.log(`  ${k.padEnd(20)} ${f(k, r.metrics[k]).padStart(6)} -> ${f(k, m[k]).padStart(6)}`);
  console.log(`  toolTurns ${m.toolTurns ?? "n/a"}, contextTurns ${m.contextTurns ?? "n/a"}`);
  console.log(`  answers ${JSON.stringify((m as unknown as { answerSource?: unknown }).answerSource ?? null)}`);
  console.log(`  unverified left: ${unv.length}${unv.length ? " | " + unv.slice(0, 12).join("; ") : ""}`);
  if (audit) {
    for (const s of scores) {
      if (!s.hardFails.length && !s.unverifiedNumbers.length) continue;
      console.log(`  AUDIT ${s.caseId}#${s.turn}: ${[...s.hardFails.map((h) => `CRITICAL ${h}`), ...s.unverifiedNumbers.map((n) => `unverified ${n}`)].join(" | ")}`);
    }
  }
}
