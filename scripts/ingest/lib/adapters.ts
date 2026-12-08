/**
 * Source adapters. S7 is local-only: spar.si is never fetched automatically, and the authorized-source / feed
 * adapters are interfaces with stubs that refuse (no network, no credentials). The manual adapter takes a PDF the
 * operator downloaded by hand, or an extraction run directory already produced by Lead 2's pipeline.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type SourceItem =
  /** An extraction run directory (run.json + records.jsonl), e.g. Lead 2's output. */
  | { kind: "extract-run"; dir: string }
  /** A PDF that still has to be extracted. */
  | { kind: "pdf"; file: string };

export interface SourceAdapter {
  readonly name: string;
  /** Lists what this source offers right now. Must not publish, schedule or write outside the run directory. */
  discover(): SourceItem[];
}

export class AdapterNotConfigured extends Error {}

/** A directory (with run.json + records.jsonl, or exactly one PDF) or a single PDF, given by the operator. */
export class ManualAdapter implements SourceAdapter {
  readonly name = "manual";
  constructor(private readonly target: string) {}
  discover(): SourceItem[] {
    const t = path.resolve(this.target);
    if (!fs.existsSync(t)) throw new Error(`source not found: ${t}`);
    const stat = fs.statSync(t);
    if (stat.isFile()) {
      if (!/\.pdf$/i.test(t)) throw new Error(`source file is not a PDF: ${t}`);
      return [{ kind: "pdf", file: t }];
    }
    if (fs.existsSync(path.join(t, "run.json")) && fs.existsSync(path.join(t, "records.jsonl"))) return [{ kind: "extract-run", dir: t }];
    const pdfs = fs.readdirSync(t).filter((n) => /\.pdf$/i.test(n));
    if (pdfs.length !== 1) throw new Error(`source directory must hold run.json + records.jsonl, or exactly one PDF (found ${pdfs.length})`);
    return [{ kind: "pdf", file: path.join(t, pdfs[0]) }];
  }
}

/** Interface for a feed/API agreed with SPAR in the future. Stub: refuses. */
export class FeedAdapter implements SourceAdapter {
  readonly name = "feed";
  discover(): SourceItem[] {
    throw new AdapterNotConfigured("adapter:feed is not configured; no network access in S7 (interface + stub only)");
  }
}

/** Interface for an authorized download source (written permission required). Stub: refuses; spar.si is never fetched. */
export class AuthorizedSourceAdapter implements SourceAdapter {
  readonly name = "authorized-source";
  discover(): SourceItem[] {
    throw new AdapterNotConfigured("adapter:authorized-source is not configured; no network access in S7 and spar.si is never fetched automatically");
  }
}

export function adapterFor(source: string): SourceAdapter {
  if (source === "adapter:feed") return new FeedAdapter();
  if (source === "adapter:authorized-source") return new AuthorizedSourceAdapter();
  if (source.startsWith("adapter:")) throw new AdapterNotConfigured(`unknown adapter ${source}`);
  return new ManualAdapter(source);
}

/**
 * Runs Lead 2's extractor on a PDF with vision OFF (0 USD), if this worktree has it. The paid-API switch is removed
 * from the child environment. Returns the output dir, or an error code the pipeline records as a failed step.
 */
/** The repository holding the extractor code (not the data `--root`, which may be a temp copy without scripts/). */
export const CODE_ROOT = path.resolve(__dirname, "..", "..", "..");

export function runExtractor(
  pdf: string,
  outDir: string,
  opts: { catalogId?: string; pages?: string; resume?: boolean; codeRoot?: string } = {},
): { ok: true; dir: string } | { ok: false; error: string } {
  const codeRoot = opts.codeRoot ?? CODE_ROOT;
  const entry = path.join(codeRoot, "scripts", "catalog", "extract", "__main__.py");
  if (!fs.existsSync(entry)) return { ok: false, error: "extractor_unavailable: scripts/catalog/extract is not in this checkout; pass an extraction run directory instead" };
  const args = ["-m", "scripts.catalog.extract", pdf, "--out", outDir, "--vision", "off", "--quiet"];
  if (opts.catalogId) args.push("--catalog-id", opts.catalogId);
  if (opts.pages) args.push("--pages", opts.pages);
  if (opts.resume) args.push("--resume");
  const r = spawnSync(pythonBin(), args, { cwd: codeRoot, env: extractorEnv(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { ok: false, error: `extractor_unavailable: ${r.error.message}` };
  if (r.status !== 0) return { ok: false, error: `extractor_failed: exit ${r.status}: ${(r.stderr ?? "").slice(-400)}` };
  return { ok: true, dir: outDir };
}

/** `SPARKO_PYTHON` or `python`. */
export const pythonBin = () => process.env.SPARKO_PYTHON || "python";

/** Child environment for the extractor: the paid-API switch is always removed (vision stays OFF, 0 USD). */
export function extractorEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: "utf-8" };
  delete env.SPARKO_PAID_API;
  return env;
}
