/**
 * Dev v3 family scoring. A family = one intent written as 5 variants (seed, paraphrase, typo, colloquial/no-diacritics,
 * embedded). A family passes when at least 4 of its 5 cases pass every turn (threshold = ceil(0.8 * n)).
 * Main and validation families are always reported separately (validation is run, never tuned against).
 *
 * CLI: npx tsx evals/families.ts [--rescore] <result.json> [<result.json> ...]
 *   prints per-rep main/validation family pass rates, turn pass rates and criticals, then mean / min over reps.
 *   --rescore: score the stored runs with the current scorer instead of the scores saved in the file.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { CaseRun, EvalCase, TurnScore } from "./lib/types";

export type FamilyResult = { family: string; split: "main" | "validation"; cases: number; passedCases: number; pass: boolean; failingCases: string[] };
export type SplitSummary = { families: number; passedFamilies: number; familyPassRate: number | null; cases: number; casePassRate: number | null; turns: number; turnPassRate: number | null; critical: number };
export type FamilyReport = { families: FamilyResult[]; main: SplitSummary; validation: SplitSummary; all: SplitSummary };

export const familyThreshold = (n: number) => Math.ceil(0.8 * n);

/** Family of a case: explicit `family`, else the id up to "~" (dev v3 ids are `${family}~${variant}`), else the id. */
export const familyOf = (c: Pick<EvalCase, "id" | "family">) => c.family ?? c.id.split("~")[0];
export const splitOf = (c: Pick<EvalCase, "split">): "main" | "validation" => (c.split === "validation" ? "validation" : "main");

export function familyScores(cases: Pick<EvalCase, "id" | "family" | "split">[], scores: TurnScore[]): FamilyReport {
  const byCase = new Map<string, TurnScore[]>();
  for (const s of scores) byCase.set(s.caseId, [...(byCase.get(s.caseId) ?? []), s]);
  const fams = new Map<string, { split: "main" | "validation"; ids: string[] }>();
  for (const c of cases) {
    const f = familyOf(c);
    const e = fams.get(f) ?? { split: splitOf(c), ids: [] };
    e.ids.push(c.id);
    fams.set(f, e);
  }
  const casePass = (id: string) => {
    const ss = byCase.get(id) ?? [];
    return ss.length > 0 && ss.every((s) => s.pass);
  };
  const families: FamilyResult[] = [...fams.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([family, e]) => {
    const failing = e.ids.filter((id) => !casePass(id));
    const passedCases = e.ids.length - failing.length;
    return { family, split: e.split, cases: e.ids.length, passedCases, pass: passedCases >= familyThreshold(e.ids.length), failingCases: failing };
  });
  const summarize = (want: "main" | "validation" | null): SplitSummary => {
    const fs = families.filter((f) => want === null || f.split === want);
    const ids = new Set(cases.filter((c) => want === null || splitOf(c) === want).map((c) => c.id));
    const ts = scores.filter((s) => ids.has(s.caseId));
    const passedCases = [...ids].filter(casePass).length;
    return {
      families: fs.length,
      passedFamilies: fs.filter((f) => f.pass).length,
      familyPassRate: fs.length ? fs.filter((f) => f.pass).length / fs.length : null,
      cases: ids.size,
      casePassRate: ids.size ? passedCases / ids.size : null,
      turns: ts.length,
      turnPassRate: ts.length ? ts.filter((s) => s.pass).length / ts.length : null,
      critical: ts.filter((s) => s.hardFails.length > 0).length,
    };
  };
  return { families, main: summarize("main"), validation: summarize("validation"), all: summarize(null) };
}

const pct = (x: number | null) => (x == null ? "n/a" : `${(x * 100).toFixed(1)}%`);

export function familyMarkdown(r: FamilyReport): string {
  const L: string[] = ["## Family scoring (pass = at least 4 of 5 variants fully pass)", "", "| Split | Families | Family pass | Case pass | Turn pass | Critical turns |", "|---|---|---|---|---|---|"];
  for (const [k, s] of [["main", r.main], ["validation", r.validation]] as const) L.push(`| ${k} | ${s.passedFamilies}/${s.families} | ${pct(s.familyPassRate)} | ${pct(s.casePassRate)} | ${pct(s.turnPassRate)} | ${s.critical} |`);
  const failing = r.families.filter((f) => !f.pass);
  L.push("", `Failing families (${failing.length}): ${failing.map((f) => `\`${f.family}\`${f.split === "validation" ? " (val)" : ""} ${f.passedCases}/${f.cases}`).join(", ") || "none"}`, "");
  return L.join("\n");
}

/** Scores of stored runs under the current scorer (cases missing from the case file are skipped). */
export async function rescoreRuns(cases: EvalCase[], runs: CaseRun[]): Promise<TurnScore[]> {
  const { scoreCase } = await import("./score");
  const byId = new Map(cases.map((c) => [c.id, c]));
  return runs.flatMap((r) => {
    const c = byId.get(r.caseId);
    return c ? scoreCase(c, r) : [];
  });
}

async function main(args: string[]): Promise<void> {
  const rescore = args.includes("--rescore");
  const files = args.filter((a) => a !== "--rescore");
  if (!files.length) {
    console.error("usage: npx tsx evals/families.ts [--rescore] <result.json> [...]");
    process.exitCode = 2;
    return;
  }
  const rows: { file: string; r: FamilyReport; fallback: number; turns: number }[] = [];
  for (const f of files) {
    if (/holdout/i.test(f)) {
      console.error(`skipping ${f}: holdout results are not read by this tool`);
      continue;
    }
    const j = JSON.parse(readFileSync(f, "utf8")) as { scores: TurnScore[]; runs: CaseRun[]; meta: { casesFile: string } };
    const cf = JSON.parse(readFileSync(j.meta.casesFile, "utf8")) as { cases: EvalCase[] } | EvalCase[];
    const all = Array.isArray(cf) ? cf : cf.cases;
    const ran = new Set(j.runs.map((r) => r.caseId));
    const ranCases = all.filter((c) => ran.has(c.id));
    const r = familyScores(ranCases, rescore ? await rescoreRuns(ranCases, j.runs) : j.scores);
    const turns = j.runs.flatMap((x) => x.turns);
    rows.push({ file: f, r, fallback: turns.filter((t) => t.mode === "fallback").length, turns: turns.length });
  }
  for (const x of rows) {
    console.log(`${x.file.split(/[\\/]/).pop()}: main fam ${pct(x.r.main.familyPassRate)} turn ${pct(x.r.main.turnPassRate)} | val fam ${pct(x.r.validation.familyPassRate)} turn ${pct(x.r.validation.turnPassRate)} | crit ${x.r.all.critical} | fallback ${pct(x.turns ? x.fallback / x.turns : null)}`);
  }
  if (rows.length > 1) {
    const stat = (g: (x: (typeof rows)[number]) => number | null) => {
      const v = rows.map(g).filter((n): n is number => n != null);
      return v.length ? `mean ${pct(v.reduce((a, b) => a + b, 0) / v.length)} min ${pct(Math.min(...v))}` : "n/a";
    };
    console.log(`main family: ${stat((x) => x.r.main.familyPassRate)} | main turn: ${stat((x) => x.r.main.turnPassRate)}`);
    console.log(`validation family: ${stat((x) => x.r.validation.familyPassRate)} | validation turn: ${stat((x) => x.r.validation.turnPassRate)}`);
    console.log(`critical turns total: ${rows.reduce((a, x) => a + x.r.all.critical, 0)} | fallback: ${stat((x) => (x.turns ? x.fallback / x.turns : null))}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main(process.argv.slice(2));
