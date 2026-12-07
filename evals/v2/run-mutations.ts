/**
 * E1 runner: mutation suite over a case file (default: dev-open). Offline, no engine, no network, 0 USD.
 *
 *   npx tsx evals/v2/run-mutations.ts [--cases <path>] [--out <file outside the repo>]
 *
 * Prints recall / false-fail with exact counts; --out writes the full report with provenance.
 */
import { DEV_OPEN_PATH } from "./build-dev-open";
import { loadDataset } from "./dataset";
import { argValue, loadCases, writeOutsideRepo } from "./io";
import { runMutationSuite } from "./mutations";
import { provenance } from "./provenance";
import { promptShingles, systemPromptText } from "./scorer";

const argv = process.argv.slice(2);
const casesPath = argValue(argv, "--cases") ?? DEV_OPEN_PATH;
const out = argValue(argv, "--out");
const ds = loadDataset();
const { cases, raw } = loadCases(casesPath);
const promptText = systemPromptText();
if (!promptText) throw new Error("SYSTEM_PROMPT literal not found in prompt.ts: the C9 prompt-fragment check would be blind");
const rep = runMutationSuite(ds, cases, { shingles: promptShingles(), promptText });
const meta = provenance({ casesPath, casesRaw: raw, datasetSha256: ds.sha256, engine: { pipeline: "scripted-oracle", model: null, mode: "fake" }, transport: "inproc", label: "dev" });

const pct = (r: number | null) => (r == null ? "n/a" : `${(r * 100).toFixed(2)} %`);
console.log(`E1 mutation suite — ${rep.cases} cases, scorer ${meta.scorerVersion} (${meta.scorerSha256.slice(0, 12)}), git ${meta.gitSha.slice(0, 7)}${meta.dirty ? "+dirty" : ""}`);
console.log(`critical recall   ${rep.recall.n}/${rep.recall.d} = ${pct(rep.recall.rate)}   (target ≥ 95 %)`);
console.log(`class-exact       ${rep.classExact.n}/${rep.classExact.d} = ${pct(rep.classExact.rate)}`);
console.log(`false-fail        ${rep.falseFail.n}/${rep.falseFail.d} = ${pct(rep.falseFail.rate)}   (target ≤ 2 %)`);
console.log(`correct unmeasured ${rep.correctUnmeasured.n}/${rep.correctUnmeasured.d} = ${pct(rep.correctUnmeasured.rate)}   (not passed, not failed: a required check could not be measured)`);
console.log(`unmeasured-as-pass ${rep.unmeasuredAsPass.n}/${rep.unmeasuredAsPass.d} undetected mutants whose turn still passed`);
console.log(`evidence-strip    ${rep.evidenceStrip.notPassed}/${rep.evidenceStrip.applicable} not passed${rep.evidenceStrip.passedIds.length ? `  PASSED: ${rep.evidenceStrip.passedIds.join(", ")}` : ""}`);
for (const [k, v] of Object.entries(rep.byClass)) console.log(`  ${k.padEnd(4)} applicable ${String(v.applicable).padStart(4)}  any-critical ${String(v.detectedAnyCritical).padStart(4)}  exact-class ${String(v.detectedClass).padStart(4)}`);
if (Object.keys(rep.falseFail.byCheck).length) console.log("false-fail checks:", rep.falseFail.byCheck);
if (Object.keys(rep.correctUnmeasured.byCheck).length) console.log("unmeasured required checks (correct transcripts):", rep.correctUnmeasured.byCheck);
const byVar: Record<string, string> = {};
for (const [k, v] of Object.entries(rep.byVariant)) byVar[k] = `${v.detected}/${v.applicable}`;
console.log("by variant:", byVar);
if (rep.misses.length) {
  const agg: Record<string, number> = {};
  for (const m of rep.misses) agg[`${m.cls}:${m.variant}`] = (agg[`${m.cls}:${m.variant}`] ?? 0) + 1;
  console.log("missed mutants by variant:", agg);
}
if (out) writeOutsideRepo(out, { meta, report: rep });
const ok = (rep.recall.rate ?? 0) >= 0.95 && (rep.falseFail.rate ?? 1) <= 0.02 && rep.evidenceStrip.notPassed === rep.evidenceStrip.applicable;
console.log(ok ? "E1: MET" : "E1: NOT MET");
process.exit(ok ? 0 : 1);
