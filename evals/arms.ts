/**
 * Model-routing arms (S5): run the same cases under CHAT_V2_MODEL_ROUTING = haiku | selective | sonnet and decide,
 * with paired statistics, whether a candidate arm is adopted over the baseline.
 *
 *   npx tsx evals/arms.ts run --arms haiku,sonnet --cases evals/cases/dev-v3.json --split main --repeat 3 \
 *       --budget-usd 4 --out <dir> [--family a,b] [--sample N] [--dry]  # --budget-usd caps EACH arm; --dry: no --live, $0
 *   npx tsx evals/arms.ts compare --a <baseline.json ...> --b <candidate.json ...> [--rescore] [--out <file.md>]
 *
 * Adoption rule (S5-PLAN): candidate main family pass rate gains >= 3 points over the baseline, the paired bootstrap 95 % CI
 * of that gain excludes 0, and the candidate has 0 critical turns. Per-turn McNemar (exact, two-sided) is reported too.
 * Report per arm: criticals, fallback rate, repair rate, p50/p95 latency, cost.
 *
 * Until the Chat lead's routing flag exists in src/lib/assistant/v2, `sonnet` is emulated with CHAT_V2_MODEL=claude-sonnet-5-5
 * (every turn on Sonnet = the flag's `sonnet` semantics) and `selective` is refused.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { familyScores, rescoreRuns, splitOf } from "./families";
import { percentile } from "./score";
import type { CaseRun, EvalCase, TurnScore } from "./lib/types";

const here = dirname(fileURLToPath(import.meta.url));
export const ARMS = ["haiku", "selective", "sonnet"] as const;
export type Arm = (typeof ARMS)[number];
export const SONNET = "claude-sonnet-5-5";
export const HAIKU = "claude-haiku-5-5";
export const ADOPT_MIN_GAIN_PTS = 3;

// ------------------------------------------------------------------ statistics (pure, unit-tested)

/** Exact two-sided McNemar p-value from the discordant counts b (A pass, B fail) and c (A fail, B pass). */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  // P(X <= k), X ~ Bin(n, 0.5), in log space
  const lf = (m: number) => { let s = 0; for (let i = 2; i <= m; i++) s += Math.log(i); return s; };
  const lnN = lf(n);
  let cdf = 0;
  for (let i = 0; i <= k; i++) cdf += Math.exp(lnN - lf(i) - lf(n - i) - n * Math.LN2);
  return Math.min(1, 2 * cdf);
}

/** Seeded PRNG (mulberry32) so bootstrap CIs are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired cluster bootstrap of mean(b) - mean(a) over units (families). a[i], b[i] = the unit's score in each arm
 * (e.g. family pass share over reps). Returns the observed diff and the percentile CI.
 */
export function bootstrapDiff(a: number[], b: number[], iters = 10_000, seed = 20261204, level = 0.95): { diff: number; lo: number; hi: number } {
  if (a.length !== b.length) throw new Error("bootstrapDiff: unpaired inputs");
  const n = a.length;
  if (!n) return { diff: 0, lo: 0, hi: 0 };
  const d = a.map((x, i) => b[i] - x);
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const r = rng(seed);
  const stats: number[] = [];
  for (let it = 0; it < iters; it++) {
    let s = 0;
    for (let j = 0; j < n; j++) s += d[Math.floor(r() * n)];
    stats.push(s / n);
  }
  stats.sort((x, y) => x - y);
  const q = (p: number) => stats[Math.min(iters - 1, Math.max(0, Math.floor(p * iters)))];
  return { diff: mean(d), lo: q((1 - level) / 2), hi: q(1 - (1 - level) / 2) };
}

export type Decision = { adopt: boolean; reasons: string[] };
/** Adoption rule: gain >= 3 points, CI excludes 0 (lower bound > 0), candidate criticals = 0. Gains are fractions. */
export function decide(gain: { diff: number; lo: number; hi: number }, candidateCriticals: number): Decision {
  const reasons: string[] = [];
  if (gain.diff * 100 < ADOPT_MIN_GAIN_PTS) reasons.push(`gain ${(gain.diff * 100).toFixed(1)} pts < ${ADOPT_MIN_GAIN_PTS}`);
  if (!(gain.lo > 0)) reasons.push(`95% CI [${(gain.lo * 100).toFixed(1)}, ${(gain.hi * 100).toFixed(1)}] does not exclude 0`);
  if (candidateCriticals > 0) reasons.push(`${candidateCriticals} critical turn(s)`);
  return { adopt: reasons.length === 0, reasons };
}

// ------------------------------------------------------------------ result files

type Result = { meta: { casesFile: string; model: string | null; budgetAborted: boolean; selection?: { repeat?: number } }; scores: TurnScore[]; runs: CaseRun[] };
export type ArmData = { label: string; reps: { file: string; res: Result; cases: EvalCase[] }[] };

function loadResult(file: string): { file: string; res: Result; cases: EvalCase[] } {
  if (/holdout/i.test(file)) throw new Error(`refusing to read ${file}: holdout results are not read by this tool`);
  const res = JSON.parse(readFileSync(file, "utf8")) as Result;
  const cf = JSON.parse(readFileSync(res.meta.casesFile, "utf8")) as { cases: EvalCase[] } | EvalCase[];
  const all = Array.isArray(cf) ? cf : cf.cases;
  const ran = new Set(res.runs.map((r) => r.caseId));
  return { file, res, cases: all.filter((c) => ran.has(c.id)) };
}

const key = (caseId: string, turn: number) => `${caseId}#${turn}`;

export type ArmMetrics = {
  label: string; model: string | null; reps: number; turns: number; skipped: number;
  familyPassMain: number[]; familyPassVal: (number | null)[]; turnPass: number;
  critical: number; fallbackRate: number; repairRate: number; p50: number; p95: number; costUsd: number; budgetAborted: boolean;
};

export function armMetrics(d: ArmData): ArmMetrics {
  const turns = d.reps.flatMap((r) => r.res.runs.flatMap((x) => x.turns));
  const ran = turns.filter((t) => t.mode !== "skipped");
  const scores = d.reps.flatMap((r) => r.res.scores);
  const fam = d.reps.map((r) => familyScores(r.cases, r.res.scores));
  return {
    label: d.label,
    model: d.reps[0]?.res.meta.model ?? null,
    reps: d.reps.length,
    turns: ran.length,
    skipped: turns.length - ran.length,
    familyPassMain: fam.map((f) => f.main.familyPassRate ?? 0),
    familyPassVal: fam.map((f) => f.validation.familyPassRate),
    turnPass: scores.length ? scores.filter((s) => s.pass).length / scores.length : 0,
    critical: scores.filter((s) => s.hardFails.length > 0).length,
    fallbackRate: ran.length ? ran.filter((t) => t.mode === "fallback").length / ran.length : 0,
    repairRate: ran.length ? ran.filter((t) => t.diag?.repaired || /\srepaired=ok(\s|$)/.test(t.diag?.raw ?? "")).length / ran.length : 0,
    p50: percentile(ran.map((t) => t.latencyMs), 50),
    p95: percentile(ran.map((t) => t.latencyMs), 95),
    costUsd: turns.reduce((s, t) => s + (t.costUsd || 0), 0),
    budgetAborted: d.reps.some((r) => r.res.meta.budgetAborted),
  };
}

/** Per-family pass share over reps (main split only), for the families both arms ran. */
function familyShares(d: ArmData): Map<string, number> {
  const acc = new Map<string, { pass: number; n: number }>();
  for (const r of d.reps) for (const f of familyScores(r.cases, r.res.scores).families) {
    if (f.split !== "main") continue;
    const e = acc.get(f.family) ?? { pass: 0, n: 0 };
    e.pass += f.pass ? 1 : 0;
    e.n++;
    acc.set(f.family, e);
  }
  return new Map([...acc].map(([k, v]) => [k, v.pass / v.n]));
}

export type Comparison = {
  a: ArmMetrics; b: ArmMetrics;
  mcnemar: { pairs: number; bothPass: number; aOnly: number; bOnly: number; bothFail: number; p: number };
  familyGain: { diff: number; lo: number; hi: number; families: number };
  decision: Decision;
};

/** Pairs rep i of A with rep i of B, turn by turn (main split); turns skipped in either arm are excluded. */
export function compare(A: ArmData, B: ArmData): Comparison {
  const reps = Math.min(A.reps.length, B.reps.length);
  const m = { pairs: 0, bothPass: 0, aOnly: 0, bOnly: 0, bothFail: 0, p: 1 };
  for (let i = 0; i < reps; i++) {
    const ra = A.reps[i], rb = B.reps[i];
    const mainIds = new Set(ra.cases.filter((c) => splitOf(c) === "main").map((c) => c.id));
    const skipped = (res: Result) => new Set(res.runs.flatMap((r) => r.turns.map((t, j) => (t.mode === "skipped" ? key(r.caseId, j) : "")).filter(Boolean)));
    const sa = skipped(ra.res), sb = skipped(rb.res);
    const pb = new Map(rb.res.scores.map((s) => [key(s.caseId, s.turn), s.pass]));
    for (const s of ra.res.scores) {
      const k = key(s.caseId, s.turn);
      if (!mainIds.has(s.caseId) || sa.has(k) || sb.has(k) || !pb.has(k)) continue;
      const bp = pb.get(k)!;
      m.pairs++;
      if (s.pass && bp) m.bothPass++;
      else if (s.pass) m.aOnly++;
      else if (bp) m.bOnly++;
      else m.bothFail++;
    }
  }
  m.p = mcnemarExact(m.aOnly, m.bOnly);
  const fa = familyShares({ ...A, reps: A.reps.slice(0, reps) }), fb = familyShares({ ...B, reps: B.reps.slice(0, reps) });
  const fams = [...fa.keys()].filter((f) => fb.has(f)).sort();
  const g = bootstrapDiff(fams.map((f) => fa.get(f)!), fams.map((f) => fb.get(f)!));
  const am = armMetrics(A), bm = armMetrics(B);
  return { a: am, b: bm, mcnemar: m, familyGain: { ...g, families: fams.length }, decision: decide(g, bm.critical) };
}

const pct = (x: number | null | undefined) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);
const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

export function comparisonMarkdown(c: Comparison): string {
  const row = (x: ArmMetrics) => {
    const vals = x.familyPassVal.filter((v): v is number => v != null);
    return `| ${x.label} | ${x.model ?? "-"} | ${x.reps} | ${pct(mean(x.familyPassMain))} (min ${pct(Math.min(...x.familyPassMain))}) | ${vals.length ? pct(mean(vals)) : "n/a"} | ${pct(x.turnPass)} | ${x.critical} | ${pct(x.fallbackRate)} | ${pct(x.repairRate)} | ${Math.round(x.p50)} / ${Math.round(x.p95)} | $${x.costUsd.toFixed(3)} (${x.turns ? `$${((x.costUsd / x.turns) * 1000).toFixed(2)}/1k turns` : "-"})${x.skipped ? `, ${x.skipped} skipped` : ""}${x.budgetAborted ? " BUDGET-ABORTED" : ""} |`;
  };
  const m = c.mcnemar;
  return [
    `# Arms: ${c.b.label} vs baseline ${c.a.label}`,
    "",
    "| Arm | Model | Reps | Main family pass (mean) | Validation family | Turn pass | Critical turns | Fallback | Repair | p50 / p95 ms | Cost |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    row(c.a),
    row(c.b),
    "",
    `- Main family gain (paired cluster bootstrap over ${c.familyGain.families} families, 10k, seeded): **${(c.familyGain.diff * 100).toFixed(1)} pts**, 95% CI [${(c.familyGain.lo * 100).toFixed(1)}, ${(c.familyGain.hi * 100).toFixed(1)}]`,
    `- Per-turn McNemar (main, ${m.pairs} paired turns): both pass ${m.bothPass}, baseline only ${m.aOnly}, candidate only ${m.bOnly}, both fail ${m.bothFail}; exact p = ${m.p.toPrecision(3)}`,
    `- Decision: **${c.decision.adopt ? "ADOPT" : "DO NOT ADOPT"}**${c.decision.reasons.length ? ` (${c.decision.reasons.join("; ")})` : ""}`,
    "",
  ].join("\n");
}

// ------------------------------------------------------------------ CLI

function routingSupported(): boolean {
  const dir = join(here, "..", "src", "lib", "assistant", "v2");
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { recursive: true }).some((f) => /\.ts$/.test(String(f)) && readFileSync(join(dir, String(f)), "utf8").includes("CHAT_V2_MODEL_ROUTING"));
}

function armEnv(arm: Arm, supported: boolean): { env: Record<string, string>; note: string } {
  if (supported) return { env: { CHAT_V2_MODEL_ROUTING: arm }, note: `CHAT_V2_MODEL_ROUTING=${arm}` };
  if (arm === "haiku") return { env: { CHAT_V2_MODEL: HAIKU }, note: `routing flag absent: CHAT_V2_MODEL=${HAIKU}` };
  if (arm === "sonnet") return { env: { CHAT_V2_MODEL: SONNET }, note: `routing flag absent: emulated with CHAT_V2_MODEL=${SONNET}` };
  throw new Error("arm `selective` needs CHAT_V2_MODEL_ROUTING in src/lib/assistant/v2 (Chat lead); not present in this tree");
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
function list(argv: string[], name: string): string[] {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith("--"); j++) out.push(argv[j]);
  return out;
}

export type ArmsPlan = { arms: Arm[]; budget: string; cases: string; out: string; dry: boolean; pass: string[] };

/**
 * Parses `arms.ts run` flags. `--dry` runs the same pipeline WITHOUT `--live`: run.ts then hides ANTHROPIC_API_KEY and V2
 * answers through its deterministic fallback ($0), so the spawn, arm env, result loading and report are exercised.
 */
export function planArms(argv: string[]): ArmsPlan {
  const arms = (flag(argv, "--arms") ?? "haiku,sonnet").split(",").filter(Boolean) as Arm[];
  for (const a of arms) if (!ARMS.includes(a)) throw new Error(`unknown arm ${a}; use ${ARMS.join("|")}`);
  const budget = flag(argv, "--budget-usd");
  if (!budget || !(Number(budget) > 0)) throw new Error("--budget-usd (per arm) is required");
  const cases = flag(argv, "--cases") ?? "evals/cases/dev-v3.json";
  if (/holdout/i.test(cases)) throw new Error("arms never run on holdout cases");
  const out = resolve(flag(argv, "--out") ?? join(here, "results", "arms"));
  const pass: string[] = [];
  for (const f of ["--split", "--family", "--sample", "--repeat", "--concurrency", "--tags", "--limit"]) {
    const v = flag(argv, f);
    if (v !== undefined) pass.push(f, v);
  }
  return { arms, budget, cases, out, dry: argv.includes("--dry"), pass };
}

/** run.ts arguments for one arm; `--live` only when not dry. */
export function runArgsFor(plan: ArmsPlan, dir: string): string[] {
  return ["--engine", "v2", ...(plan.dry ? [] : ["--live"]), "--cases", plan.cases, "--budget-usd", plan.budget, "--out", dir, ...plan.pass];
}

function runArms(argv: string[]): void {
  const plan = planArms(argv);
  const { arms, budget, out } = plan;
  const supported = routingSupported();
  const data: ArmData[] = [];
  for (const arm of arms) {
    const { env, note } = armEnv(arm, supported);
    const dir = join(out, arm);
    mkdirSync(dir, { recursive: true });
    const before = new Set(readdirSync(dir));
    console.error(`[arms] ${arm}: ${note}, ${plan.dry ? "DRY (no --live, deterministic fallback, $0)" : `budget $${budget}`}`);
    const r = spawnSync(process.execPath, ["--import", "tsx", join(here, "run.ts"), ...runArgsFor(plan, dir)], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "inherit"],
      cwd: join(here, ".."),
    });
    if (r.status !== 0) throw new Error(`run.ts failed for arm ${arm} (exit ${r.status})`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json") && !before.has(f)).sort().map((f) => join(dir, f));
    data.push({ label: arm, reps: files.map(loadResult) });
  }
  const md: string[] = [];
  for (let i = 1; i < data.length; i++) md.push(comparisonMarkdown(compare(data[0], data[i])));
  if (data.length === 1) md.push(JSON.stringify(armMetrics(data[0]), null, 2));
  const file = join(out, `arms-${new Date().toISOString().replace(/[:.]/g, "-")}.md`);
  writeFileSync(file, md.join("\n"));
  console.log(md.join("\n"));
  console.error(`[arms] report: ${file}`);
}

async function compareCli(argv: string[]): Promise<void> {
  const a = list(argv, "--a"), b = list(argv, "--b");
  if (!a.length || !b.length) throw new Error("usage: arms.ts compare --a <baseline.json ...> --b <candidate.json ...> [--rescore] [--out file.md]");
  const label = (fs: string[], d: string) => flag(argv, d) ?? fs[0].split(/[\\/]/).slice(-2, -1)[0] ?? d;
  const load = async (f: string) => {
    const r = loadResult(f);
    // --rescore: score the stored runs with the current scorer, so files from older scorer versions compare on equal terms.
    if (argv.includes("--rescore")) r.res.scores = await rescoreRuns(r.cases, r.res.runs);
    return r;
  };
  const c = compare({ label: label(a, "--a-label"), reps: await Promise.all(a.map(load)) }, { label: label(b, "--b-label"), reps: await Promise.all(b.map(load)) });
  const md = comparisonMarkdown(c);
  const o = flag(argv, "--out");
  if (o) writeFileSync(o, md);
  console.log(md);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "run") runArms(rest);
    else if (cmd === "compare") compareCli(rest).catch((e) => {
      console.error(`[arms] ${(e as Error).message}`);
      process.exitCode = 2;
    });
    else {
      console.error("usage: npx tsx evals/arms.ts run|compare ... (see header)");
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`[arms] ${(e as Error).message}`);
    process.exitCode = 2;
  }
}
