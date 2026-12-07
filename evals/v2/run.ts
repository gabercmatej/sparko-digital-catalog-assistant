/**
 * Eval runner v2 (Lead 5, S7): records each case through an engine + transport, scores it with scorer v2, prints the
 * headline (per-turn, scenario, multi-turn task success, criticals by class, by tag, by clock, with n/d and 95 % CI).
 *
 *   npx tsx evals/v2/run.ts                                   dev-open, fallback engine, in-process     (0 USD)
 *   npx tsx evals/v2/run.ts --via route                       same through the real POST /api/chat/v2 handler
 *   npx tsx evals/v2/run.ts --pipeline core                   record the S7 core pipeline instead of the legacy engine
 *   npx tsx evals/v2/run.ts --engine fake                     scripted oracle (scorer self-check, no engine)
 *   SPARKO_PAID_API=1 npx tsx evals/v2/run.ts --engine live --budget-usd 2 [--reps 1]      paid, capped
 *   SPARKO_PAID_API=1 npx tsx evals/v2/run.ts --judge --budget-usd 0.5 [--judge-model m]   optional quality judge, capped, non-gating
 *   npx tsx evals/v2/run.ts --cases <private file> --out <file outside the repo> [--label independent]
 *   npx tsx evals/v2/run.ts --via http --base-url http://localhost:3000 [--cookie-file <path>]
 *
 * Blind sets (anything but the in-repo dev-open file): stdout carries aggregates only (by tag, clock, check, critical
 * class); per-case detail goes to --out, which must be outside the repo. Consumed sets are labelled
 * "regression — consumed" whatever --label says. Nothing here reads .env; the live client exists only after
 * openPaidGate() (SPARKO_PAID_API=1 + --budget-usd) and every turn is charged against the cap (fail closed).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { ModelClient } from "@/lib/assistant/v2/orchestrator";
import { resolveModel } from "@/lib/assistant/v2/config";
import { DEV_OPEN_PATH } from "./build-dev-open";
import { loadDataset } from "./dataset";
import { fakeTranscript } from "./fake-engine";
import { argValue, loadCases, writeOutsideRepo } from "./io";
import { DEFAULT_JUDGE_MODEL, judgeTranscript, summariseJudge, type JudgeClient, type JudgeScore } from "./judge";
import { openPaidGate, PaidRefused, type PaidGate } from "./paid";
import { labelText, provenance } from "./provenance";
import { recordCase, type Transport } from "./record";
import { aggregateFailures, headline, promptShingles, scoreCase } from "./scorer";
import { CASE_SCHEMA, type CaseScore, type EvalCase, type RunMeta, type Transcript } from "./types";

const argv = process.argv.slice(2);
const casesPath = argValue(argv, "--cases") ?? DEV_OPEN_PATH;
const out = argValue(argv, "--out");
const engineMode = (argValue(argv, "--engine") ?? "fallback") as "fallback" | "fake" | "live";
const via = (argValue(argv, "--via") ?? "inproc") as Transport;
const pipeline = (argValue(argv, "--pipeline") ?? "legacy") as "legacy" | "core";
if (!["legacy", "core"].includes(pipeline)) throw new Error("--pipeline legacy|core");
const reps = Math.max(1, Number(argValue(argv, "--reps") ?? 1) | 0);
const labelArg = (argValue(argv, "--label") ?? "dev") as RunMeta["label"];
const only = argValue(argv, "--only");

if (!["fallback", "fake", "live"].includes(engineMode)) throw new Error("--engine fallback|fake|live");
if (!["inproc", "route", "http"].includes(via)) throw new Error("--via inproc|route|http");
if (!["dev", "independent", "regression"].includes(labelArg)) throw new Error("--label dev|independent|regression");

const isDevOpen = resolve(casesPath).toLowerCase() === resolve(DEV_OPEN_PATH).toLowerCase();
const blind = !isDevOpen;
if (blind && !out) console.log("note: blind set — per-case detail is only written with --out <path outside the repo>");

const ds = loadDataset();
const { cases: all, raw } = loadCases(casesPath);
const bad = all.filter((c) => c.schema !== CASE_SCHEMA).length;
if (bad) throw new Error(`${bad} case(s) are not ${CASE_SCHEMA}; legacy v1 sets run with evals/run.ts`);
const cases: EvalCase[] = only ? all.filter((c) => c.id.startsWith(only) || c.tags.includes(only)) : all;

const judgeOn = argv.includes("--judge");
let gate: PaidGate | null = null;
let client: ModelClient | null = null;
let judgeClient: JudgeClient | null = null;
if (engineMode === "live" || judgeOn) {
  try {
    gate = openPaidGate(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    console.error("live: ANTHROPIC_API_KEY must be in the process environment (this runner never reads .env)");
    process.exit(2);
  }
  const sdk = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 0 });
  if (engineMode === "live") client = sdk as unknown as ModelClient;
  if (judgeOn) judgeClient = sdk as unknown as JudgeClient;
}
const judgeModel = argValue(argv, "--judge-model") ?? DEFAULT_JUDGE_MODEL;
const cookieFile = argValue(argv, "--cookie-file");
const cookie = cookieFile ? readFileSync(cookieFile, "utf8").trim() : undefined;

async function main() {
  const shingles = promptShingles();
  const transcripts: Transcript[] = [];
  const scores: CaseScore[] = [];
  let stopped: string | null = null;
  const judged: JudgeScore[] = [];
  let judgeErrors = 0;
  outer: for (let r = 0; r < reps; r++) {
    for (const c of cases) {
      let t: Transcript;
      try {
        t = engineMode === "fake" ? fakeTranscript(ds, c) : await recordCase(c, { transport: via, client, gate, pipeline, baseUrl: argValue(argv, "--base-url") ?? undefined, cookie });
      } catch (e) {
        if (e instanceof PaidRefused) {
          stopped = e.message;
          break outer;
        }
        throw e;
      }
      transcripts.push(t);
      scores.push(scoreCase(ds, c, t, { shingles }));
      // Quality-only judge: separate column, never changes pass/fail. Same cap as the engine (one gate).
      if (judgeClient && !stopped) {
        try {
          judged.push(...(await judgeTranscript(judgeClient, gate, judgeModel, c, t)));
        } catch (e) {
          if (e instanceof PaidRefused) {
            stopped = e.message;
            break outer;
          }
          judgeErrors++;
        }
      }
    }
  }
  const usd = gate?.spentUsd() ?? 0;
  const meta = provenance({
    casesPath,
    casesRaw: raw,
    datasetSha256: ds.sha256,
    engine: { pipeline: engineMode === "fake" ? "scripted-oracle" : pipeline === "core" ? "v2-core" : "v2", model: engineMode === "live" ? resolveModel() : null, mode: engineMode },
    transport: engineMode === "fake" ? "inproc" : via,
    label: labelArg,
    reps,
    usd,
  });
  const h = headline(scores, transcripts, usd);
  const agg = aggregateFailures(scores);

  const f = (x: { n: number; d: number; rate: number | null; ci95: [number, number] | null }) =>
    `${x.n}/${x.d} = ${x.rate == null ? "n/a" : (x.rate * 100).toFixed(2) + " %"}${x.ci95 ? ` [${(x.ci95[0] * 100).toFixed(1)}–${(x.ci95[1] * 100).toFixed(1)}]` : ""}`;
  console.log(`eval v2 — ${labelText(meta)} — ${cases.length} cases × ${reps} — engine ${meta.engine.mode}/${meta.engine.pipeline} via ${meta.transport}`);
  console.log(`git ${meta.gitSha.slice(0, 7)}${meta.dirty ? "+dirty" : ""}  dataset ${meta.datasetSha256.slice(0, 12)}  cases ${meta.casesSha256.slice(0, 12)}  scorer ${meta.scorerVersion}/${meta.scorerSha256.slice(0, 12)}  usd ${usd.toFixed(4)}`);
  if (stopped) console.log(`STOPPED EARLY (paid gate): ${stopped}`);
  console.log(`per-turn pass        ${f(h.perTurnPass)}`);
  console.log(`scenario pass        ${f(h.scenarioPass)}`);
  console.log(`multi-turn task      ${f(h.multiTurnTaskSuccess)}`);
  console.log(`critical turns       ${f(h.criticalTurns)}  by class ${JSON.stringify(h.criticalByClass)}`);
  console.log(`grounded amounts     ${f(h.groundedAmountAccuracy)}`);
  console.log(`action claims true   ${f(h.actionClaimTruthfulness)}`);
  console.log(`latency ms           p50 ${h.latencyMs.p50} p95 ${h.latencyMs.p95}`);
  console.log("by clock:");
  for (const [k, v] of Object.entries(h.byClock)) console.log(`  ${k.padEnd(28)} ${f(v)}`);
  console.log("by tag:");
  for (const [k, v] of Object.entries(h.byTag)) console.log(`  ${k.padEnd(28)} ${f(v)}`);
  console.log("failures by check:", agg.byCheck);
  if (Object.keys(agg.unmeasured).length) console.log("unmeasured checks:", agg.unmeasured);
  const judge = judgeClient ? { model: judgeModel, errors: judgeErrors, ...summariseJudge(judged) } : null;
  if (judge) console.log(`judge (quality only, non-gating, ${judge.model}): n ${judge.n} errors ${judge.errors}  naturalness ${judge.naturalness} helpfulness ${judge.helpfulness} slovenian ${judge.slovenian}`);
  if (!blind) {
    for (const s of scores.filter((x) => !x.pass)) {
      for (const t of s.turns.filter((x) => !x.pass)) console.log(`  FAIL ${s.caseId}#${t.turn}: ${t.failures.map((x) => `${x.check}${x.critical ? `(${x.critical})` : ""}: ${x.detail}`).join(" | ")}`);
    }
  }
  if (out) writeOutsideRepo(out, { meta, headline: h, failures: agg, judge, judged, scores, transcripts });
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
