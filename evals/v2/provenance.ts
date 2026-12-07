/**
 * Provenance stamped on every eval artefact (E4): git sha + dirty flag, dataset / cases / scorer hashes, engine,
 * transport, label. Consumed sets are always labelled "regression"; only a never-scored set may be "independent".
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT, sha256 } from "./dataset";
import { SCORER_VERSION } from "./scorer";
import type { RunMeta } from "./types";

const SCORER_FILES = ["scorer.ts", "dataset.ts", "text.ts", "types.ts"].map((f) => join(REPO_ROOT, "evals", "v2", f));

function git(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function scorerSha256(): string {
  return sha256(SCORER_FILES.map((f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n")).join("\n\u0000\n"));
}

/** Paths of sets that have already been scored and unblinded: they can only ever be regression. */
const CONSUMED = [join(REPO_ROOT, "evals", "cases", "holdout.json")].map((p) => resolve(p).toLowerCase());

export function isConsumed(casesPath: string): boolean {
  return CONSUMED.includes(resolve(casesPath).toLowerCase());
}

export function provenance(p: {
  casesPath: string;
  casesRaw: string | Buffer;
  datasetSha256: string;
  engine: RunMeta["engine"];
  transport: RunMeta["transport"];
  label: RunMeta["label"];
  reps?: number;
  judge?: RunMeta["judge"];
  usd?: number;
}): RunMeta {
  const label = isConsumed(p.casesPath) ? "regression" : p.label;
  return {
    gitSha: git(["rev-parse", "HEAD"]) ?? "unknown",
    dirty: (git(["status", "--porcelain", "--untracked-files=no"]) ?? "x").length > 0,
    datasetSha256: p.datasetSha256,
    casesSha256: sha256(p.casesRaw),
    scorerVersion: SCORER_VERSION,
    scorerSha256: scorerSha256(),
    judge: p.judge ?? { model: null, promptSha256: null },
    engine: p.engine,
    clockPolicy: "per-case",
    reps: p.reps ?? 1,
    startedAt: new Date().toISOString(),
    usd: p.usd ?? 0,
    label,
    transport: p.transport,
  };
}

export function labelText(meta: RunMeta): string {
  return meta.label === "regression" ? "regression — consumed" : meta.label;
}
