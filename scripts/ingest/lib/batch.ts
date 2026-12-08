/**
 * `ingest <pdf|folder>`: one command for one or many manually downloaded catalog PDFs.
 *
 * 1. triage (no PDF is parsed here): integrity (`%PDF-` header, `%%EOF` trailer, size limit, no symlinks), sha256,
 *    duplicates (inside the batch, against the base version, against earlier runs), edition (editions.ts);
 * 2. one pipeline run per accepted PDF, in file-name order. Without --dry-run the runs are CHAINED: each builds on
 *    the version the previous one assembled, so the last version holds the whole batch (one audit, one publish);
 * 3. a batch manifest `.ingest/batches/<batchId>.json` and the next commands.
 *
 * A failed PDF never stops the batch (the next one builds on the last good version); nothing is ever published.
 */
import fs from "node:fs";
import path from "node:path";
import { listVersions, readManifest, readPointer } from "./dataset";
import { identifyEdition, type Edition } from "./editions";
import { hashOf, sha256File, writeJson } from "./fsutil";
import { ingestDir } from "./paths";
import { listRuns, runPipeline, STEPS } from "./pipeline";

export const MAX_PDF_BYTES = 200 * 1024 * 1024;

export type PdfCheck = { ok: boolean; bytes: number; problems: string[] };

/** Cheap structural checks before anything parses the (untrusted) file. */
export function checkPdf(file: string): PdfCheck {
  const problems: string[] = [];
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { ok: false, bytes: 0, problems: ["file not found"] };
  }
  if (st.isSymbolicLink()) return { ok: false, bytes: 0, problems: ["symbolic links are not followed"] };
  if (!st.isFile()) return { ok: false, bytes: 0, problems: ["not a regular file"] };
  if (st.size === 0) return { ok: false, bytes: 0, problems: ["empty file"] };
  if (st.size > MAX_PDF_BYTES) return { ok: false, bytes: st.size, problems: [`${(st.size / 1048576).toFixed(0)} MB is over the ${MAX_PDF_BYTES / 1048576} MB limit`] };
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(Math.min(8, st.size));
    fs.readSync(fd, head, 0, head.length, 0);
    if (!head.toString("latin1").startsWith("%PDF-")) problems.push("not a PDF (no %PDF- header)");
    const n = Math.min(2048, st.size);
    const tail = Buffer.alloc(n);
    fs.readSync(fd, tail, 0, n, st.size - n);
    if (!tail.toString("latin1").includes("%%EOF")) problems.push("truncated or damaged (no %%EOF trailer)");
  } finally {
    fs.closeSync(fd);
  }
  return { ok: problems.length === 0, bytes: st.size, problems };
}

/** The PDFs of a batch input: a file, or the `*.pdf` files directly in a folder (sorted, not recursive). */
export function collectPdfs(input: string): string[] {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`not found: ${input}`);
  if (fs.statSync(abs).isDirectory()) {
    const files = fs
      .readdirSync(abs)
      .filter((n) => /\.pdf$/i.test(n))
      .sort()
      .map((n) => path.join(abs, n));
    if (!files.length) throw new Error(`no .pdf files in ${input}`);
    return files;
  }
  return [abs];
}

export type BatchItem = {
  file: string;
  bytes: number;
  sha256: string | null;
  edition: Edition | null;
  status: "new" | "duplicate" | "rejected";
  reason: string | null;
  priorRuns: { runId: string; status: string; dryRun: boolean; catalogId: string | null; base: string | null; version: string | null }[];
  run?: { runId: string; status: string; base: string | null; version: string | null; inDatasets: boolean; publishable: boolean; reasons: string[]; failed: { step: string; error: string | null }[] };
};

export type BatchOptions = { dryRun?: boolean; catalogId?: string; today?: string; allowPartial?: boolean };

/** Triage only: reads checksums and names, never parses a PDF. */
export function planBatch(root: string, input: string, opts: BatchOptions = {}): BatchItem[] {
  const files = collectPdfs(input);
  if (opts.catalogId && files.length > 1) throw new Error("--catalog-id names one edition; give it with a single PDF, not a folder");
  const pointer = readPointer(root);
  const base = pointer ? readManifest(root, pointer.current) : null;
  const runs = listRuns(root);
  const seenSha = new Map<string, string>();
  const seenId = new Map<string, string>();
  return files.map((file): BatchItem => {
    const chk = checkPdf(file);
    const item: BatchItem = { file, bytes: chk.bytes, sha256: null, edition: null, status: "rejected", reason: null, priorRuns: [] };
    if (!chk.ok) return { ...item, reason: chk.problems.join("; ") };
    const sha = sha256File(file);
    item.sha256 = sha;
    item.priorRuns = runs
      .filter((r) => r.steps.checksum.output?.pdfSha256 === sha)
      .map((r) => ({
        runId: r.runId,
        status: r.status,
        dryRun: r.options.dryRun,
        catalogId: (r.steps.checksum.output?.catalogId as string | undefined) ?? null,
        base: r.base,
        version: (r.steps.assemble.output?.version as string | undefined) ?? null,
      }));
    try {
      item.edition = identifyEdition(file, opts.catalogId);
    } catch (e) {
      return { ...item, reason: (e as Error).message };
    }
    if (!item.edition) return { ...item, reason: `unknown edition name ${JSON.stringify(path.basename(file))}: run it alone with --catalog-id <id>` };
    const twin = seenSha.get(sha);
    if (twin) return { ...item, status: "duplicate", reason: `same bytes as ${path.basename(twin)} in this batch` };
    seenSha.set(sha, file);
    const live = base?.catalogs.find((c) => c.sourcePdfSha256 === sha) ?? null;
    if (live) return { ...item, status: "duplicate", reason: `already catalog ${live.id} in ${pointer!.current}` };
    if (base?.builtFrom.extractRuns.some((r) => r.pdfSha256 === sha)) return { ...item, status: "duplicate", reason: `already extracted into ${pointer!.current}` };
    // the same bytes already became an unpublished candidate on the current base (under any catalog id): continue
    // with that run instead of building a second candidate. A failed/running run proceeds (resume); a candidate on
    // an older base or one whose version is gone is rebuilt.
    const versions = listVersions(root);
    const cand = item.priorRuns.find((p) => p.status === "done" && !p.dryRun && p.version && versions.includes(p.version) && p.base === (pointer?.current ?? null));
    if (cand) return { ...item, status: "duplicate", reason: `already ingested by ${cand.runId} into candidate ${cand.version} (not published: continue with that run)` };
    const dry = opts.dryRun ? item.priorRuns.find((p) => p.status === "done" && p.dryRun && p.catalogId === item.edition!.catalogId) : undefined;
    if (dry) return { ...item, status: "duplicate", reason: `already dry-run as ${dry.runId}; re-run without --dry-run` };
    // same edition id already published: without a recorded checksum (catalogs imported before S7) it is the same
    // edition, with a different recorded checksum it is a re-issue that needs a deliberate new id
    const sameId = base?.catalogs.find((c) => c.id === item.edition!.catalogId) ?? null;
    if (sameId && !sameId.sourcePdfSha256)
      return { ...item, status: "duplicate", reason: `edition ${sameId.id} is already in ${pointer!.current} (no checksum on record; a corrected re-issue needs --catalog-id <new id>)` };
    if (sameId)
      return { ...item, reason: `edition ${sameId.id} is already in ${pointer!.current} from different bytes: a corrected re-issue needs --catalog-id <new id>` };
    const idTwin = seenId.get(item.edition.catalogId);
    if (idTwin) return { ...item, reason: `identifies as ${item.edition.catalogId} like ${path.basename(idTwin)} (different bytes): ingest it alone with --catalog-id` };
    seenId.set(item.edition.catalogId, file);
    return { ...item, status: "new" };
  });
}

export type BatchResult = { batchId: string; manifest: string; dryRun: boolean; base: string | null; candidate: string | null; items: BatchItem[]; next: string[] };

export function runBatch(root: string, input: string, opts: BatchOptions = {}, log: (s: string) => void = () => {}): BatchResult {
  const items = planBatch(root, input, opts);
  const dryRun = !!opts.dryRun;
  const base0 = readPointer(root)?.current ?? null;
  const batchId = `b-${hashOf({ items: items.map((i) => [path.basename(i.file), i.sha256]), dryRun, base0, catalogId: opts.catalogId ?? null }).slice(0, 12)}`;
  let chain: string | null = null; // the last version this batch assembled into datasets/
  for (const it of items) {
    if (it.status !== "new") {
      log(`${path.basename(it.file)}: ${it.status} (${it.reason})`);
      continue;
    }
    log(`${path.basename(it.file)}: ${it.edition!.catalogId} ...`);
    const t0 = Date.now();
    const r = runPipeline(root, {
      source: it.file,
      dryRun,
      today: opts.today,
      allowPartial: opts.allowPartial,
      catalogId: opts.catalogId,
      ...(chain && !dryRun ? { base: chain } : {}),
    });
    const s = r.state;
    const asm = s.steps.assemble.output ?? {};
    const gate = (s.steps.publish_gate.output ?? {}) as { publishable?: boolean; reasons?: string[] };
    it.run = {
      runId: r.runId,
      status: s.status,
      base: s.base,
      version: (asm.version as string | undefined) ?? null,
      inDatasets: asm.inDatasets === true,
      publishable: gate.publishable === true,
      reasons: gate.reasons ?? [],
      failed: STEPS.filter((n) => s.steps[n].status === "failed").map((n) => ({ step: n, error: s.steps[n].error })),
    };
    if (it.run.inDatasets && it.run.version && listVersions(root).includes(it.run.version)) chain = it.run.version;
    log(`  ${r.runId} ${s.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s; version ${it.run.version ?? "-"}${it.run.inDatasets ? "" : " (not in datasets/)"}`);
  }
  const ran = items.filter((i) => i.run);
  const next: string[] = [];
  for (const i of ran) next.push(`ingest validate ${i.run!.runId}`, `ingest review ${i.run!.runId} --html`);
  if (chain) next.push(`ingest audit ${chain} --export audit.csv  (one audit covers the whole batch)`, `ingest publish ${chain}  (plan; then --yes --by <name>, separately authorised)`);
  else if (dryRun && ran.length) next.push("dry run: fix what validate/review report, then re-run without --dry-run");
  const result: BatchResult = { batchId, manifest: "", dryRun, base: base0, candidate: chain, items, next };
  const file = path.join(ingestDir(root), "batches", `${batchId}.json`);
  writeJson(file, { schema: "sparko.ingest.batch/1", ...result, input: path.resolve(input), at: new Date().toISOString() });
  result.manifest = path.relative(root, file).replace(/\\/g, "/");
  return result;
}
