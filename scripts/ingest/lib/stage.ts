/**
 * Deterministic asset staging for a PDF run (scripts/ingest/assets.py, local, 0 USD):
 * - page images, thumbnails, cover and the PDF copy are rendered ONCE per PDF into a content-addressed cache
 *   (`.ingest/cache/pages/<sha16>/`) and copied into the run's `public/catalog/<id>/`;
 * - product images are made from the extractor's packshot crop (acceptable_source), else from the offer box
 *   (needs_review), else a white placeholder (missing), into the run's `public/products/`;
 * - nothing reaches `<root>/public` before a validated, non-dry assemble, and then only ADDITIVELY: a file that
 *   already exists with different bytes is refused (production assets are never rewritten).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODE_ROOT, extractorEnv, pythonBin } from "./adapters";
import { renameRetry, sha256File, writeJson } from "./fsutil";
import { assetFile, cacheDir } from "./paths";

export type ImageQuality = "verified_clean" | "acceptable_source" | "needs_review" | "missing";
/** One image candidate assets.py tried for a product (embedded -> mask -> page_crop -> offer_box), with its pixel sha256. */
export type ImageCandidate = { method: "embedded" | "mask" | "page_crop" | "offer_box"; source: string; sha256: string | null; width?: number; height?: number; accepted: boolean; rejected: string[] };
export type ProductImageResult = {
  out: string;
  width: number;
  height: number;
  /** sha256 of the written WebP file */
  sha256: string;
  quality: ImageQuality;
  method: string;
  lumaStd: number;
  /** method of the candidate written to `out` (null: placeholder) */
  selected: string | null;
  candidates: ImageCandidate[];
};
export type ProductImageJob = {
  productId: string;
  contentHash: string | null;
  pageIndex: number;
  bbox: [number, number, number, number] | null;
  /** page rect of the embedded image the extractor picked for the offer (packshot.bbox), when known */
  packshotBbox?: [number, number, number, number] | null;
};

/** Worker processes for local rendering: leave one CPU free, at most 4. */
export const assetJobs = () => Math.max(1, Math.min(os.cpus().length - 1, 4));

function runAssets(args: string[]): Record<string, unknown> {
  const r = spawnSync(pythonBin(), [path.join(CODE_ROOT, "scripts", "ingest", "assets.py"), ...args, "--jobs", String(assetJobs())], {
    cwd: CODE_ROOT,
    env: extractorEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new Error(`assets.py could not start (${r.error.message}); set SPARKO_PYTHON to a Python with pymupdf and Pillow`);
  if (r.status !== 0) {
    const why = r.status === 2 ? "input error" : "internal error";
    throw new Error(`assets.py ${args[0]} ${why} (exit ${r.status}): ${(r.stderr || "").trim().split(/\r?\n/).slice(-3).join(" | ")}`);
  }
  const last = (r.stdout || "").trim().split(/\r?\n/).pop() ?? "";
  try {
    return JSON.parse(last) as Record<string, unknown>;
  } catch {
    throw new Error(`assets.py ${args[0]}: unreadable output ${JSON.stringify(last.slice(0, 200))}`);
  }
}

type PagesManifest = { renderVersion: string; pdfSha256: string; pages: number; complete: boolean; files: Record<string, { w: number | null; h: number | null; sha256: string }> };

/**
 * Copies the manifest's files from the page cache to `dest`. Manifest keys are checked like any other untrusted
 * public path (`assetFile`): a key with "..", ".", a backslash, ":" or NUL is refused before anything is copied, so a
 * tampered cache manifest can never read or write outside the cache and the catalog directory.
 */
export function copyPageFiles(cache: string, dest: string, rels: string[]) {
  const pairs = rels.map((rel) => [assetFile([cache], `/${rel}`), assetFile([dest], `/${rel}`)] as const);
  for (const [from, to] of pairs) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

/** Renders (or reuses) the page assets of `pdf` and copies them to `<publicRoot>/catalog/<catalogId>/`. */
export function stagePages(root: string, pdf: string, pdfSha256: string, catalogId: string, publicRoot: string) {
  const cache = cacheDir(root, "pages", pdfSha256.slice(0, 16));
  const t0 = Date.now();
  const r = runAssets(["pages", pdf, cache]);
  const man = JSON.parse(fs.readFileSync(path.join(cache, "manifest.json"), "utf8")) as PagesManifest;
  if (man.pdfSha256 !== pdfSha256) throw new Error(`page cache ${cache} belongs to another PDF`);
  copyPageFiles(cache, path.join(publicRoot, "catalog", catalogId), Object.keys(man.files));
  return { pages: man.pages, cached: !!r.cached, files: Object.keys(man.files).length, renderVersion: man.renderVersion, ms: Date.now() - t0 };
}

/** Makes one product image per job into `<publicRoot>/products/<productId>.webp`. */
export function stageProductImages(workDir: string, pdf: string, cropsDir: string | null, jobs: ProductImageJob[], publicRoot: string): Record<string, ProductImageResult> {
  const outDir = path.join(publicRoot, "products");
  fs.mkdirSync(outDir, { recursive: true });
  const spec = {
    pdf,
    crops: cropsDir,
    items: jobs.map((j) => ({ out: path.join(outDir, `${j.productId}.webp`), contentHash: j.contentHash, pageIndex: j.pageIndex, bbox: j.bbox, packshotBbox: j.packshotBbox ?? null })),
  };
  const jobsFile = path.join(workDir, "product-image-jobs.json");
  writeJson(jobsFile, spec);
  const r = runAssets(["products", jobsFile]);
  const out: Record<string, ProductImageResult> = {};
  for (const res of (r.results as ProductImageResult[]) ?? []) out[path.basename(res.out, ".webp")] = res;
  return out;
}

const walk = (dir: string, base = dir): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))]))
    : [];

/**
 * Copies a run's staged `public/` into the repository's `public/` additively. Checks every file first: any
 * existing file with different bytes refuses the whole copy (nothing is written).
 */
export function promoteAssets(stagedPublic: string, rootPublic: string): { copied: number; identical: number } {
  const files = walk(stagedPublic);
  const conflicts: string[] = [];
  let identical = 0;
  const todo: string[] = [];
  for (const rel of files) {
    const to = path.join(rootPublic, rel);
    if (!fs.existsSync(to)) todo.push(rel);
    else if (sha256File(to) === sha256File(path.join(stagedPublic, rel))) identical++;
    else conflicts.push(rel.replace(/\\/g, "/"));
  }
  if (conflicts.length)
    throw new Error(`${conflicts.length} staged asset(s) would overwrite different files in public/ (${conflicts.slice(0, 3).join(", ")}); existing assets are never rewritten`);
  for (const rel of todo) {
    const to = path.join(rootPublic, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const tmp = `${to}.tmp-${process.pid}`;
    fs.copyFileSync(path.join(stagedPublic, rel), tmp);
    renameRetry(tmp, to);
  }
  return { copied: todo.length, identical };
}
