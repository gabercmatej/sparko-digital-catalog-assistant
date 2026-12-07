/** Shared CLI I/O for the v2 eval runners: case loading and the "results never land in the repo" rule. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { REPO_ROOT } from "./dataset";
import type { EvalCase } from "./types";

export function argValue(argv: readonly string[], flag: string): string | null {
  const i = argv.indexOf(flag);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : null;
}

/** Loads .jsonl (one case per line) or .json (array). Case content is never echoed. */
export function loadCases(path: string): { cases: EvalCase[]; raw: string } {
  const raw = readFileSync(path, "utf8");
  const trimmed = raw.trim();
  const cases = trimmed.startsWith("[") ? (JSON.parse(trimmed) as EvalCase[]) : trimmed.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as EvalCase);
  return { cases, raw };
}

export function isInsideRepo(path: string): boolean {
  const rel = relative(resolve(REPO_ROOT), resolve(path));
  return !rel.startsWith("..") && !/^[a-zA-Z]:/.test(rel);
}

/** Writes JSON to a path OUTSIDE the repository; refuses in-repo paths so private cases / results never get committed. */
export function writeOutsideRepo(path: string, data: unknown): void {
  if (isInsideRepo(path)) throw new Error(`refusing to write eval output inside the repo: ${path} — pass --out <path outside the repo>`);
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}
