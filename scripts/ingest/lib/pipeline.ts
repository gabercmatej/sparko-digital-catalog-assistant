/**
 * `ingest run`: 16 resumable, idempotent steps (CONTRACTS §4). State lives in `.ingest/runs/<runId>/run.json`.
 * Every step records an input hash (its parameters chained with the previous step's output hash) and an output
 * hash; `--resume` (or re-running the same inputs) skips a done step whose input hash is unchanged.
 * The run never publishes: step 15 only states whether `ingest publish <version>` would be accepted.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Catalog, Product } from "../../../src/lib/types";
import { adapterFor, runExtractor, type SourceItem } from "./adapters";
import { assemble } from "./assemble";
import { csvCell, parseCsv, unescapeCell } from "./audit";
export { csvCell, parseCsv, unescapeCell };
import {
  buildManifest,
  computeVersion,
  diffLoaded,
  listVersions,
  offerWindow,
  parseTexts,
  readManifest,
  readPointer,
  readVersionTexts,
  type Texts,
  splitChecks,
  validateDataset,
  writeVersion,
} from "./dataset";
import { hashOf, sha256File, todayIso, webpSize, writeAtomic, writeJson } from "./fsutil";
import { type DecisionLog, decisionsPath, imageFromDecision, loadImageDecisions } from "./imageDecisions";
import { withLock } from "./lock";
import { identifyEdition } from "./editions";
import { assetFile, cacheDir, DATA_FILES, publicDir, RUN_ID_RE, runDir, runsDir, versionDir } from "./paths";
import { type ImageQuality, type ProductImageJob, type ProductImageResult, promoteAssets, stagePages, stageProductImages } from "./stage";
import { cleanText, type ExtractionRecord, isPartialRun, type Normalised, normaliseRecords, parseOverrideValue, readExtraction, readOverrides, type ReviewItem } from "./records";
import { serializeDataset } from "./serialize";
import type { Check, Loaded } from "./types";

export const STEPS = [
  "discover",
  "fetch",
  "checksum",
  "dedupe",
  "render",
  "extract",
  "normalise",
  "identity",
  "knowledge",
  "validity",
  "validate",
  "review",
  "assemble",
  "diff",
  "publish_gate",
  "report",
] as const;
export type StepName = (typeof STEPS)[number];

export type StepState = {
  status: "pending" | "done" | "skipped" | "failed";
  inputHash: string | null;
  outputHash: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  output: Record<string, unknown> | null;
};

export type RunOptions = {
  dryRun: boolean;
  retire: string[];
  homeOrder: number | null;
  /** Override files given on the command line (the run's own `overrides.jsonl` is always read too). */
  overrides: string[];
  today: string;
  /** A partial extraction (complete:false / page subset) may only be assembled into datasets/ with --allow-partial. */
  allowPartial?: boolean;
  /** Catalog id of a PDF source (`--catalog-id`); else identified from the file name (editions.ts). */
  catalogId?: string;
  /** Base version instead of the published one (a batch chains its runs: each builds on the previous version). */
  base?: string;
};

export type RunState = {
  schema: "sparko.ingest.run/1";
  runId: string;
  source: string;
  options: RunOptions;
  base: string | null;
  createdAt: string;
  updatedAt: string;
  status: "running" | "done" | "failed" | "duplicate";
  steps: Record<StepName, StepState>;
};

export type RunResult = { runId: string; dir: string; state: RunState; executed: StepName[]; skipped: StepName[] };

const OVERRIDES_FILE = "overrides.jsonl";
const statePath = (dir: string) => path.join(dir, "run.json");

function freshSteps(): Record<StepName, StepState> {
  const s = {} as Record<StepName, StepState>;
  for (const n of STEPS) s[n] = { status: "pending", inputHash: null, outputHash: null, startedAt: null, finishedAt: null, error: null, output: null };
  return s;
}

export function readRunState(root: string, runId: string): RunState {
  if (!RUN_ID_RE.test(runId)) throw new Error(`invalid run id ${runId}`);
  const f = statePath(runDir(root, runId));
  if (!fs.existsSync(f)) throw new Error(`unknown run ${runId}`);
  return JSON.parse(fs.readFileSync(f, "utf8")) as RunState;
}

export function listRuns(root: string): RunState[] {
  const dir = runsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => RUN_ID_RE.test(n) && fs.existsSync(statePath(path.join(dir, n))))
    .map((n) => readRunState(root, n))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Content fingerprint of a source (so a changed file invalidates the run's steps). */
function fingerprint(items: SourceItem[]): string {
  return hashOf(
    items.map((it) =>
      it.kind === "pdf"
        ? { kind: it.kind, sha: sha256File(it.file) }
        : { kind: it.kind, run: sha256File(path.join(it.dir, "run.json")), records: sha256File(path.join(it.dir, "records.jsonl")) },
    ),
  );
}

type Ctx = {
  root: string;
  dir: string;
  state: RunState;
  base: Loaded | null;
  baseTexts: Texts | null;
  out: Partial<Record<StepName, Record<string, unknown>>>;
};

type StepDef = { params: (c: Ctx) => unknown; run: (c: Ctx) => Record<string, unknown> & { skipped?: boolean } };

const workDir = (c: Ctx) => path.join(c.dir, "work");
const readWork = (c: Ctx): Texts => {
  const t = {} as Texts;
  for (const f of DATA_FILES) t[f] = fs.readFileSync(path.join(workDir(c), f), "utf8");
  return t;
};
const needBase = (c: Ctx): Loaded => {
  if (!c.base) throw new Error("no datasets/current.json; run `ingest init` first");
  return c.base;
};
const o = <T>(c: Ctx, step: StepName, key: string) => c.out[step]?.[key] as T;
const isPdf = (c: Ctx) => o<string>(c, "fetch", "kind") === "pdf";
/** The run's staged public/ (rendered pages, product images): searched before `<root>/public`. */
const stagedPublic = (c: Ctx) => path.join(c.dir, "public");
const assetRoots = (c: Ctx) => (isPdf(c) ? [stagedPublic(c)] : []);
/** The decision log is an input of the image step and of validation: a changed log re-runs both (never a stale image). */
const decisionLogHash = (c: Ctx) => (fs.existsSync(decisionsPath(c.root)) ? sha256File(decisionsPath(c.root)) : null);

function readNormalised(c: Ctx): Normalised {
  return JSON.parse(fs.readFileSync(path.join(c.dir, "normalised.json"), "utf8")) as Normalised;
}

const STEP_DEFS: Record<StepName, StepDef> = {
  // 1. what does the source offer? (manual dir/PDF; feed/authorized adapters are stubs that refuse)
  discover: {
    params: (c) => ({ source: c.state.source }),
    run: (c) => {
      const adapter = adapterFor(c.state.source);
      const items = adapter.discover();
      if (items.length !== 1) throw new Error(`expected exactly one source item, got ${items.length}`);
      return { adapter: adapter.name, items, fingerprint: fingerprint(items) };
    },
  },
  // 2. copy the input into the run directory (the original is never modified)
  fetch: {
    params: () => null,
    run: (c) => {
      const [item] = o<SourceItem[]>(c, "discover", "items");
      const inDir = path.join(c.dir, "input");
      fs.mkdirSync(inDir, { recursive: true });
      if (item.kind === "pdf") {
        fs.copyFileSync(item.file, path.join(inDir, "source.pdf"));
        return { kind: "pdf", file: "input/source.pdf", sourceName: path.basename(item.file) };
      }
      for (const f of ["run.json", "records.jsonl"]) fs.copyFileSync(path.join(item.dir, f), path.join(inDir, f));
      return { kind: "extract-run", dir: "input" };
    },
  },
  // 3. checksums of what was copied
  checksum: {
    params: () => null,
    run: (c) => {
      const kind = o<string>(c, "fetch", "kind");
      if (kind === "pdf") {
        const name = o<string>(c, "fetch", "sourceName");
        const ed = identifyEdition(name, c.state.options.catalogId);
        if (!ed) throw new Error(`cannot identify the edition of ${JSON.stringify(name)}; pass --catalog-id <id> (e.g. spar-4926)`);
        return { kind, pdfSha256: sha256File(path.join(c.dir, "input", "source.pdf")), catalogId: ed.catalogId, edition: ed };
      }
      const run = JSON.parse(fs.readFileSync(path.join(c.dir, "input", "run.json"), "utf8")) as { pdfSha256?: string; catalogId?: string };
      return { kind, pdfSha256: run.pdfSha256 ?? null, catalogId: run.catalogId ?? null, recordsSha256: sha256File(path.join(c.dir, "input", "records.jsonl")) };
    },
  },
  // 4. already ingested? (same PDF + same records in the current version's provenance)
  dedupe: {
    params: (c) => ({ base: c.state.base }),
    run: (c) => {
      if (!c.state.base) return { duplicate: false, reason: "no base version" };
      const m = readManifest(c.root, c.state.base);
      const pdf = o<string | null>(c, "checksum", "pdfSha256");
      const rec = o<string | undefined>(c, "checksum", "recordsSha256");
      const sameRun = m.builtFrom.extractRuns.find((r) => r.pdfSha256 === pdf && (rec == null || r.recordsSha256 === rec));
      const samePdf = m.catalogs.find((x) => x.sourcePdfSha256 && x.sourcePdfSha256 === pdf);
      if (sameRun) return { duplicate: true, reason: `records ${rec?.slice(0, 12)} of PDF ${pdf?.slice(0, 12)} are already in ${c.state.base}` };
      if (samePdf) return { duplicate: true, reason: `PDF ${pdf?.slice(0, 12)} is already catalog ${samePdf.id} in ${c.state.base}` };
      return { duplicate: false, reason: null };
    },
  },
  // 5. page rendering belongs to Lead 2's pipeline; ingest only reports which page images exist
  render: {
    params: () => null,
    run: (c) => {
      if (isPdf(c)) {
        const r = stagePages(c.root, path.join(c.dir, "input", "source.pdf"), o<string>(c, "checksum", "pdfSha256"), o<string>(c, "checksum", "catalogId"), stagedPublic(c));
        return { ...r, staged: `public/catalog/${o<string>(c, "checksum", "catalogId")}/` };
      }
      const catalogId = o<string | null>(c, "checksum", "catalogId");
      const pagesDir = catalogId ? path.join(publicDir(c.root), "catalog", catalogId, "pages") : null;
      const present = pagesDir && fs.existsSync(pagesDir) ? fs.readdirSync(pagesDir).filter((n) => n.endsWith(".webp")).length : 0;
      return { skipped: true, reason: "rendering is done by the catalog pipeline (Lead 2); ingest reads public/catalog/<id>/", pageImagesPresent: present };
    },
  },
  // 6. extraction: read Lead 2's run, or run the local extractor with vision OFF (0 USD)
  extract: {
    params: () => null,
    run: (c) => {
      let dir = path.join(c.dir, "input");
      let cache: string | null = null;
      const t0 = Date.now();
      if (isPdf(c)) {
        // content-addressed: the extractor's own page cache (--resume) makes a re-run or an interrupted run incremental
        const id = o<string>(c, "checksum", "catalogId");
        cache = cacheDir(c.root, "extract", `${o<string>(c, "checksum", "pdfSha256").slice(0, 16)}-${id}`);
        const r = runExtractor(path.join(c.dir, "input", "source.pdf"), cache, { catalogId: id, resume: true });
        if (!r.ok) throw new Error(`${r.error} (pages already extracted stay cached in ${cache}; re-run the same command to resume)`);
        dir = path.join(c.dir, "extract");
        fs.mkdirSync(dir, { recursive: true });
        for (const f of ["run.json", "records.jsonl"]) fs.copyFileSync(path.join(cache, f), path.join(dir, f));
      }
      const loaded = readExtraction(dir);
      const paid = loaded.problems.filter((p) => p.includes("paid vision"));
      if (paid.length) throw new Error(paid.join("; "));
      return {
        dir: path.relative(c.dir, dir).replace(/\\/g, "/"),
        ...(cache ? { cache: path.relative(c.root, cache).replace(/\\/g, "/"), ms: Date.now() - t0, pagesResumed: (loaded.run as { pagesResumed?: number }).pagesResumed ?? null } : {}),
        catalogId: loaded.run.catalogId,
        pdfSha256: loaded.run.pdfSha256,
        pipelineVersion: loaded.run.pipelineVersion,
        recordsSha256: loaded.recordsSha256,
        records: loaded.records.length,
        invalidLines: loaded.invalid.length,
        partial: isPartialRun(loaded.run),
        pages: loaded.run.pages,
        pagesProcessed: loaded.run.pagesProcessed ?? null,
        problems: loaded.problems,
      };
    },
  },
  // 7. overrides + acceptance + mapping to offer candidates
  normalise: {
    params: (c) => ({ overrides: readOverrides(overrideFiles(c)).sha256 }),
    run: (c) => {
      const loaded = readExtraction(path.join(c.dir, o<string>(c, "extract", "dir")));
      const ov = readOverrides(overrideFiles(c));
      const norm = normaliseRecords(loaded, ov.overrides);
      writeJson(path.join(c.dir, "normalised.json"), norm);
      return { counts: norm.counts, overridesSha256: ov.sha256, overrideProblems: ov.problems };
    },
  },
  // 8. ids (identity keys, minted ids, exact/probable matches) and the draft dataset
  identity: {
    params: (c) => ({ base: c.state.base, retire: c.state.options.retire, homeOrder: c.state.options.homeOrder, today: c.state.options.today, ...(isPdf(c) ? { imageDecisions: decisionLogHash(c) } : {}) }),
    run: (c) => {
      const base = needBase(c);
      const loaded = readExtraction(path.join(c.dir, o<string>(c, "extract", "dir")));
      const a = assemble(base, loaded.run, readNormalised(c), {
        root: c.root,
        retire: c.state.options.retire,
        homeOrder: c.state.options.homeOrder ?? undefined,
        today: c.state.options.today,
        assetRoots: assetRoots(c),
      });
      const images = isPdf(c) ? stageImages(c, loaded.records, a) : null;
      const texts = serializeDataset(a.dataset, c.baseTexts ?? {});
      for (const f of DATA_FILES) writeAtomic(path.join(workDir(c), f), texts[f]);
      return {
        catalogId: a.catalogId,
        newProducts: a.newProductIds.length,
        newProductIds: a.newProductIds,
        exactMatches: a.identity.exact,
        probableMatches: a.identity.probable,
        retired: a.retired,
        ...(images ? { productImages: images } : {}),
        note: "only exact identity matches may auto-merge; probable matches are listed for review and stay separate",
      };
    },
  },
  // 9. product knowledge must cover every live product
  knowledge: {
    params: () => null,
    run: (c) => {
      const d = parseTexts(readWork(c));
      const kp = d.knowledge.products as Record<string, unknown>;
      const ids = o<string[]>(c, "identity", "newProductIds");
      const missing = d.catalog.products.filter((p) => !kp[p.id]).map((p) => p.id);
      if (missing.length) throw new Error(`knowledge missing for ${missing.length} live product(s): ${missing.slice(0, 5).join(", ")}`);
      return { liveProducts: d.catalog.products.length, newProducts: ids.length, coverage: 1 };
    },
  },
  // 10. validity windows of the new catalog (printed dates stay as printed)
  validity: {
    params: () => null,
    run: (c) => {
      const d = parseTexts(readWork(c));
      const id = o<string>(c, "identity", "catalogId");
      const cat = d.catalog.catalogs.find((x) => x.id === id) as Catalog;
      const pl = new Map<string, (typeof d.catalog.placements)[number]>();
      for (const p of d.catalog.placements) if (!pl.has(p.offerId)) pl.set(p.offerId, p);
      const bySource: Record<string, number> = {};
      const today = c.state.options.today;
      let expired = 0;
      let unresolved = 0;
      for (const off of d.catalog.offers.filter((x) => x.catalogId === id)) {
        const w = offerWindow(off, cat, pl.get(off.id));
        if (!w) {
          unresolved++;
          continue;
        }
        bySource[w.source] = (bySource[w.source] ?? 0) + 1;
        if (w.to < today) expired++;
      }
      if (unresolved) throw new Error(`${unresolved} offer(s) of ${id} have no usable validity window`);
      const warnings: string[] = [];
      if (cat.validTo < today) warnings.push(`catalog ${id} ended ${cat.validTo} (before ${today})`);
      if (expired) warnings.push(`${expired} offer(s) already expired on ${today}`);
      return { catalog: { id, validFrom: cat.validFrom, validTo: cat.validTo }, windowSources: bySource, expired, warnings };
    },
  },
  // 11. the full dataset validation (same checks as `publish`)
  validate: {
    // assets are produced outside ingest (page renders, packshots): their state is part of the input, so a resume
    // after adding them re-validates
    params: (c) => ({ base: c.state.base, assets: assetFingerprint(c), imageDecisions: decisionLogHash(c) }),
    run: (c) => {
      const checks: Check[] = validateDataset(c.root, parseTexts(readWork(c)), c.base, assetRoots(c));
      writeJson(path.join(c.dir, "checks.json"), checks);
      const split = splitChecks(checks);
      return { passed: checks.every((x) => x.pass), failed: checks.filter((x) => !x.pass).map((x) => `${x.name}: ${x.detail}`), factual: split.factual, visual: split.visual };
    },
  },
  // 12. the review queue (records not auto-accepted; nothing in it enters the dataset)
  review: {
    params: () => null,
    run: (c) => {
      const norm = readNormalised(c);
      const items: ReviewItem[] = norm.review;
      writeJson(path.join(c.dir, "review.json"), items);
      const byReason: Record<string, number> = {};
      for (const it of items) byReason[it.reason] = (byReason[it.reason] ?? 0) + 1;
      return { pending: items.length, invalidRecords: items.filter((it) => it.kind === "invalid_record").length, byReason, rejected: norm.rejected.length, nonPriced: norm.nonPriced.length };
    },
  },
  // 13. write the version: dry-run → run dir only; otherwise datasets/<v>/ (unpublished)
  assemble: {
    params: (c) => ({ dryRun: c.state.options.dryRun, today: c.state.options.today, allowPartial: !!c.state.options.allowPartial }),
    run: (c) => {
      const texts = readWork(c);
      const d = parseTexts(texts);
      const checks = JSON.parse(fs.readFileSync(path.join(c.dir, "checks.json"), "utf8")) as Check[];
      const version = computeVersion(texts, c.state.options.today);
      // only a validated version goes to datasets/ (versions there are immutable); a failed or dry one stays in the run dir
      // a partial extraction never becomes a publishable version unless the operator said --allow-partial
      const partialBlocked = !!o<boolean>(c, "extract", "partial") && !c.state.options.allowPartial;
      const local = c.state.options.dryRun || !checks.every((x) => x.pass) || partialBlocked;
      const dir = local ? path.join(c.dir, "dataset", version) : versionDir(c.root, version);
      const reused = !local && listVersions(c.root).includes(version);
      const manifest = reused
        ? readManifest(c.root, version)
        : buildManifest(c.root, texts, d, checks, version, {
            base: c.state.base ? readManifest(c.root, c.state.base) : null,
            extractRuns: [
              {
                pdfSha256: o<string>(c, "extract", "pdfSha256"),
                pipelineVersion: o<string>(c, "extract", "pipelineVersion"),
                recordsSha256: o<string>(c, "extract", "recordsSha256"),
              },
            ],
            overridesSha256: o<string | null>(c, "normalise", "overridesSha256"),
            sourcePdfSha256: { [o<string>(c, "identity", "catalogId")]: o<string>(c, "extract", "pdfSha256") },
          });
      // a version in datasets/ may be published, so its staged assets must be in public/ (additive, never overwriting)
      const assets = !local && fs.existsSync(stagedPublic(c)) ? promoteAssets(stagedPublic(c), publicDir(c.root)) : null;
      writeVersion(dir, texts, manifest);
      return { version, ...(assets ? { assetsCopied: assets.copied, assetsAlreadyPresent: assets.identical } : {}), dir: path.relative(c.root, dir).replace(/\\/g, "/"), dryRun: c.state.options.dryRun, inDatasets: !local, reused, validationPassed: manifest.validation.passed, partialBlocked };
    },
  },
  // 14. what changes against the current version
  diff: {
    params: () => null,
    run: (c) => {
      const d = diffLoaded(c.state.base ?? "none", needBase(c), o<string>(c, "assemble", "version"), parseTexts(readWork(c)));
      writeJson(path.join(c.dir, "diff.json"), d);
      return { ...d, lostIds: d.lostIds.length, lostIdsSample: d.lostIds.slice(0, 10) } as unknown as Record<string, unknown>;
    },
  },
  // 15. would `ingest publish` accept it? Never publishes.
  publish_gate: {
    params: () => null,
    run: (c) => {
      const version = o<string>(c, "assemble", "version");
      const reasons: string[] = [];
      if (c.state.options.dryRun) reasons.push("dry run: the version exists only in the run directory");
      if (o<boolean>(c, "extract", "partial") && !c.state.options.allowPartial)
        reasons.push(`partial extraction (${o<number | null>(c, "extract", "pagesProcessed") ?? "?"}/${o<number>(c, "extract", "pages")} pages or complete:false): re-extract the whole PDF, or re-run with --allow-partial`);
      const ovProblems = o<string[]>(c, "normalise", "overrideProblems") ?? [];
      if (ovProblems.length) reasons.push(`${ovProblems.length} override line(s) refused: ${ovProblems.slice(0, 3).join("; ")}`);
      if (!o<boolean>(c, "validate", "passed")) reasons.push(`validation failed: ${o<string[]>(c, "validate", "failed").join("; ")}`);
      const lost = o<number>(c, "diff", "lostIds");
      if (lost) reasons.push(`${lost} id(s) of ${c.state.base} would stop resolving`);
      const warnings = [...o<string[]>(c, "validity", "warnings")];
      const pending = o<number>(c, "review", "pending");
      const invalid = o<number | undefined>(c, "review", "invalidRecords") ?? 0;
      if (invalid)
        reasons.push(`${invalid} schema-invalid records.jsonl line(s) unresolved: reject them in the review sheet or re-extract (ingest review ${c.state.runId} --export); --allow-pending does not cover them`);
      if (pending - invalid > 0)
        reasons.push(`${pending - invalid} record(s) await review and are NOT in this version: decide them (ingest review ${c.state.runId} --export / --apply) or publish with --allow-pending --by <name>`);
      const probable = o<unknown[]>(c, "identity", "probableMatches").length;
      if (probable) warnings.push(`${probable} probable identity match(es) kept as separate products`);
      return {
        publishable: reasons.length === 0,
        reasons,
        warnings,
        audit: `ingest audit ${version} --export <file>, check every row against the PDF, then ingest audit ${version} --apply <file> --by <name>`,
        command: reasons.length === 0 ? `ingest publish ${version} --yes --by <name>` : null,
        published: false,
        note: "ingest run never publishes; a person audits the version (ingest audit), reads the plan (ingest publish <version>) and publishes with --yes --by <name>",
      };
    },
  },
  // 16. report.json + report.md
  report: {
    params: () => null,
    run: (c) => {
      const s = c.state;
      const json = { runId: s.runId, source: s.source, base: s.base, options: s.options, steps: Object.fromEntries(STEPS.filter((n) => n !== "report").map((n) => [n, { status: s.steps[n].status, output: s.steps[n].output }])) };
      writeJson(path.join(c.dir, "report.json"), json);
      writeAtomic(path.join(c.dir, "report.md"), reportMarkdown(c));
      return { files: ["report.json", "report.md"] };
    },
  },
};

/** Presence and size of every asset the new catalog and its new products reference. */
function assetFingerprint(c: Ctx): string {
  const d = parseTexts(readWork(c));
  const id = o<string>(c, "identity", "catalogId");
  const fresh = new Set(o<string[]>(c, "identity", "newProductIds"));
  const cat = d.catalog.catalogs.find((x) => x.id === id);
  const srcs = [
    ...(cat ? [cat.pdfUrl, cat.cover.src, ...cat.pages.flatMap((p) => [p.image.src, p.thumb.src])] : []),
    ...d.catalog.products.filter((p) => fresh.has(p.id)).map((p) => p.image.src),
  ];
  const roots = [...assetRoots(c), publicDir(c.root)];
  return hashOf(
    srcs.map((s) => {
      const f = assetFile(roots, s);
      return [s, fs.existsSync(f) ? (webpSize(f) ?? fs.statSync(f).size) : null];
    }),
  );
}

/**
 * Product images of the new products, staged in the run's public/. Per product assets.py tries, in this order, the
 * embedded PDF asset, a white-border mask of the printed packshot, the page crop and the offer-box crop; every
 * candidate is recorded with its source and pixel sha256 (assets.json, schema /2), the first acceptable one is used
 * (staged as at most acceptable_source, but shown as needs_review until a reviewed decision says otherwise: see
 * applyStagedImages), and a product without an acceptable candidate ends as needs_review (or missing), never as a
 * guessed image. A reviewed decision in
 * scripts/catalog/images/decisions.jsonl overrides all of it (placeholder stays a placeholder; a restore is the
 * reviewed asset or nothing). Duplicate sources of one product are staged once and decided once. An image problem
 * never drops a valid offer.
 */
/** One image job per product (a product printed twice gets one image: the first source in document order). */
export function imageJobs(sources: { productId: string; groupId: string; pdfPageIndex: number }[], records: ExtractionRecord[]): ProductImageJob[] {
  const byGroup = new Map(records.map((r) => [r.source.groupId, r]));
  const seen = new Set<string>();
  const jobs: ProductImageJob[] = [];
  for (const s of sources) {
    if (seen.has(s.productId)) continue;
    seen.add(s.productId);
    const r = byGroup.get(s.groupId);
    const bbox = r?.source.groupBbox;
    const pb = r?.packshot?.bbox;
    jobs.push({
      productId: s.productId,
      contentHash: r?.packshot?.contentHash ?? null,
      pageIndex: s.pdfPageIndex,
      bbox: bbox ? [bbox[0], bbox[1], bbox[2], bbox[3]] : null,
      packshotBbox: pb && pb.length === 4 ? [pb[0], pb[1], pb[2], pb[3]] : null,
    });
  }
  return jobs;
}

/** The shown state of an image no one has reviewed: at most needs_review (placeholder in the app). */
export const unreviewed = (q: ImageQuality): ImageQuality => (q === "missing" ? "missing" : "needs_review");

/**
 * Staged image -> dataset image for the products this run adds (`fresh`); existing products keep their reviewed image
 * untouched. A product the decision log knows gets what the decision allows (imageFromDecision), whatever was staged.
 * Returns which decision was applied per product. Mutates `products`.
 */
export function applyStagedImages(products: Product[], fresh: ReadonlySet<string>, res: Record<string, Pick<ProductImageResult, "width" | "height" | "quality">>, log: DecisionLog, publicRoots: string[]): Record<string, string> {
  if (log.errors.length) throw new Error(`image decision log unreadable (${log.errors.slice(0, 3).join("; ")}); fix it before staging images`);
  const decided: Record<string, string> = {};
  for (const p of products) {
    if (!fresh.has(p.id)) continue;
    const r = res[p.id];
    // An automatic candidate is a proposal, not a reviewed picture: nobody has looked at it yet, so it is not shown
    // (acceptable_source means "passed review", src/lib/types.ts). The staged quality stays in assets.json
    // (staged / selected / candidates) for the reviewer; only a reviewed restore in decisions.jsonl makes it visible.
    p.image = r ? { ...p.image, width: r.width, height: r.height, quality: unreviewed(r.quality) } : { ...p.image, quality: "missing" };
    const dec = log.decisions.get(p.id);
    if (dec) {
      const d = imageFromDecision(dec, p.image, publicRoots);
      p.image = d.image;
      decided[p.id] = d.applied;
    }
  }
  return decided;
}

function stageImages(c: Ctx, records: ExtractionRecord[], a: ReturnType<typeof assemble>) {
  const jobs = imageJobs(a.sources, records);
  const seen = jobs.map((j) => j.productId);
  const cache = o<string | undefined>(c, "extract", "cache");
  const crops = cache ? path.join(c.root, cache, "crops") : null;
  const log = loadImageDecisions(c.root);
  if (log.errors.length) throw new Error(`image decision log unreadable (${log.errors.slice(0, 3).join("; ")}); fix it before staging images`);
  const res = stageProductImages(c.dir, path.join(c.dir, "input", "source.pdf"), crops && fs.existsSync(crops) ? crops : null, jobs, stagedPublic(c));
  const fresh = new Set(a.newProductIds);
  const decided = applyStagedImages(a.dataset.catalog.products, fresh, res, log, [stagedPublic(c), publicDir(c.root)]);
  const byQuality: Record<ImageQuality, number> = { verified_clean: 0, acceptable_source: 0, needs_review: 0, missing: 0 };
  for (const p of a.dataset.catalog.products) if (fresh.has(p.id)) byQuality[p.image.quality as ImageQuality]++;
  const finalQuality = new Map(a.dataset.catalog.products.map((p) => [p.id, p.image.quality as ImageQuality]));
  const products = Object.fromEntries(
    seen.map((pid) => {
      const r = res[pid];
      const groupIds = a.sources.filter((s) => s.productId === pid).map((s) => s.groupId);
      const quality = (fresh.has(pid) ? finalQuality.get(pid) : r?.quality) ?? "missing";
      const base = { groupId: groupIds[0], ...(groupIds.length > 1 ? { duplicateGroupIds: groupIds.slice(1) } : {}), quality, ...(decided[pid] ? { decision: decided[pid] } : {}) };
      return [pid, r ? { ...base, staged: r.quality, method: r.method, width: r.width, height: r.height, sha256: r.sha256, lumaStd: r.lumaStd, selected: r.selected, candidates: r.candidates } : base];
    }),
  );
  writeJson(path.join(c.dir, "assets.json"), { schema: "sparko.ingest.assets/2", pages: c.out.render ?? null, decisionLog: log.file ? path.relative(c.root, log.file).split(path.sep).join("/") : null, products });
  return { byQuality, decided: Object.keys(decided).length, needsReview: seen.filter((pid) => ["needs_review", "missing"].includes(products[pid].quality)) };
}

function overrideFiles(c: Ctx): string[] {
  return [...c.state.options.overrides.map((f) => path.resolve(f)), path.join(c.dir, OVERRIDES_FILE)];
}

function reportMarkdown(c: Ctx): string {
  const s = c.state;
  const g = (n: StepName) => s.steps[n].output ?? {};
  const counts = (g("normalise").counts ?? {}) as Record<string, number>;
  const gate = g("publish_gate") as { publishable?: boolean; reasons?: string[]; warnings?: string[]; command?: string | null };
  const lines = [
    `# Ingest run ${s.runId}`,
    "",
    `- Source: \`${path.basename(s.source)}\` (${(g("discover").adapter as string) ?? "?"})`,
    `- Base version: ${s.base ?? "none"}`,
    `- Dry run: ${s.options.dryRun ? "yes" : "no"}`,
    `- Catalog: ${(g("identity").catalogId as string) ?? "?"}; retired: ${((g("identity").retired as string[]) ?? []).join(", ") || "none"}`,
    `- Records: ${counts.records ?? 0}; accepted ${counts.accepted ?? 0}; review ${counts.review ?? 0}; rejected ${counts.rejected ?? 0}; non-priced ${counts.nonPriced ?? 0}; overridden ${counts.overridden ?? 0}`,
    `- New products: ${(g("identity").newProducts as number) ?? 0}; exact matches ${((g("identity").exactMatches as unknown[]) ?? []).length}; probable ${((g("identity").probableMatches as unknown[]) ?? []).length}`,
    `- Version: ${(g("assemble").version as string) ?? "-"} (${(g("assemble").dir as string) ?? "-"})`,
    `- Validation: ${g("validate").passed ? "passed" : "FAILED"} (factual ${(g("validate").factual as { passed?: boolean } | undefined)?.passed === false ? "FAILED" : "passed"}; visual ${(g("validate").visual as { passed?: boolean } | undefined)?.passed === false ? "FAILED" : "passed"})`,
    `- Publishable: ${gate.publishable ? "yes" : "no"}${gate.command ? ` — \`${gate.command}\`` : ""}`,
    "",
    "## Steps",
    "",
    "| # | step | status |",
    "|---|---|---|",
    ...STEPS.map((n, i) => `| ${i + 1} | ${n} | ${n === "report" ? "done" : s.steps[n].status} |`),
  ];
  if (gate.reasons?.length) lines.push("", "## Not publishable because", "", ...gate.reasons.map((r) => `- ${r}`));
  if (gate.warnings?.length) lines.push("", "## Warnings", "", ...gate.warnings.map((r) => `- ${r}`));
  const failed = (g("validate").failed as string[]) ?? [];
  if (failed.length) lines.push("", "## Failed checks", "", ...failed.map((r) => `- ${r}`));
  return lines.join("\n") + "\n";
}

export type StartRun = {
  source: string;
  dryRun?: boolean;
  retire?: string[];
  homeOrder?: number | null;
  overrides?: string[];
  today?: string;
  resume?: string;
  allowPartial?: boolean;
  catalogId?: string;
  base?: string;
};

/**
 * Runs (or resumes) the pipeline. The run id is derived from the source and options, so re-running the same
 * command resumes the same run and skips every step whose inputs did not change.
 */
export function runPipeline(root: string, start: StartRun): RunResult {
  let state: RunState;
  if (start.resume) {
    state = readRunState(root, start.resume);
    if (start.overrides?.length) state.options.overrides = [...new Set([...state.options.overrides, ...start.overrides.map((f) => path.resolve(f))])];
  } else {
    const options: RunOptions = {
      dryRun: !!start.dryRun,
      retire: [...(start.retire ?? [])].sort(),
      homeOrder: start.homeOrder ?? null,
      overrides: (start.overrides ?? []).map((f) => path.resolve(f)),
      today: start.today ?? todayIso(),
      // only present when set, so the ids of existing runs stay stable
      ...(start.allowPartial ? { allowPartial: true } : {}),
      ...(start.catalogId ? { catalogId: start.catalogId } : {}),
      ...(start.base ? { base: start.base } : {}),
    };
    const source = start.source.startsWith("adapter:") ? start.source : path.resolve(start.source);
    const runId = `r-${hashOf({ source, options }).slice(0, 12)}`;
    const existing = fs.existsSync(statePath(runDir(root, runId))) ? readRunState(root, runId) : null;
    const now = new Date().toISOString();
    state = existing ?? { schema: "sparko.ingest.run/1", runId, source, options, base: null, createdAt: now, updatedAt: now, status: "running", steps: freshSteps() };
  }
  const dir = runDir(root, state.runId);
  fs.mkdirSync(dir, { recursive: true });

  return withLock(root, `ingest run ${state.runId}`, () => {
    const pointer = readPointer(root);
    if (state.options.base && !listVersions(root).includes(state.options.base)) throw new Error(`base version ${state.options.base} is not in datasets/`);
    state.base = state.options.base ?? pointer?.current ?? null;
    const baseTexts = state.base ? readVersionTexts(root, state.base) : null;
    const ctx: Ctx = { root, dir, state, base: baseTexts ? parseTexts(baseTexts) : null, baseTexts, out: {} };
    const executed: StepName[] = [];
    const skipped: StepName[] = [];
    // a hash of EVERY earlier step's output: a later step re-runs when any upstream output changed (e.g. validate
    // passes after assets were added, while the review step in between produces the same output as before)
    let prevOut = "start";
    let stop: "duplicate" | null = null;
    state.status = "running";
    for (const name of STEPS) {
      const st = state.steps[name];
      if (stop && name !== "report") {
        Object.assign(st, { status: "skipped", inputHash: null, outputHash: null, error: null, output: { skipped: true, reason: stop } });
        continue;
      }
      const def = STEP_DEFS[name];
      let inputHash: string;
      try {
        inputHash = hashOf({ step: name, prev: prevOut, params: def.params(ctx) });
      } catch (e) {
        return fail(ctx, name, e, executed, skipped);
      }
      // the report always re-runs (cheap, reflects the final state); other steps are skipped when unchanged
      if (name !== "report" && (st.status === "done" || st.status === "skipped") && st.inputHash === inputHash && st.output) {
        ctx.out[name] = st.output;
        prevOut = hashOf([prevOut, st.outputHash ?? hashOf(st.output)]);
        skipped.push(name);
        continue;
      }
      st.startedAt = new Date().toISOString();
      st.status = "pending";
      st.error = null;
      try {
        const output = def.run(ctx);
        st.output = output;
        st.outputHash = hashOf(output);
        st.inputHash = inputHash;
        st.status = output.skipped ? "skipped" : "done";
        st.finishedAt = new Date().toISOString();
        ctx.out[name] = output;
        prevOut = hashOf([prevOut, st.outputHash]);
        executed.push(name);
        // a re-executed step with an unchanged output keeps the chain (and so the later steps' input hashes) unchanged
        if (name === "dedupe" && output.duplicate) stop = "duplicate";
        saveState(ctx);
      } catch (e) {
        return fail(ctx, name, e, executed, skipped);
      }
    }
    state.status = stop ?? "done";
    saveState(ctx);
    return { runId: state.runId, dir, state, executed, skipped };
  });
}

function saveState(c: Ctx): void {
  c.state.updatedAt = new Date().toISOString();
  writeJson(statePath(c.dir), c.state);
}

function fail(c: Ctx, name: StepName, e: unknown, executed: StepName[], skipped: StepName[]): RunResult {
  const st = c.state.steps[name];
  st.status = "failed";
  st.error = (e as Error).message ?? String(e);
  st.finishedAt = new Date().toISOString();
  st.inputHash = null;
  c.state.status = "failed";
  saveState(c);
  return { runId: c.state.runId, dir: c.dir, state: c.state, executed, skipped };
}

// ------------------------------------------------------------------ review export / apply

/** Every user-visible field of a queued record, plus the reviewer's columns (decision, field, value, note). */
export const CSV_COLUMNS = [
  "key",
  "groupId",
  "pdfPage",
  "printedPage",
  "kind",
  "reason",
  "question",
  "name",
  "brand",
  "variant",
  "priceCents",
  "regularPriceCents",
  "discountPercent",
  "loyaltyRequired",
  "loyaltyPriceCents",
  "packQuantity",
  "packUnit",
  "packCount",
  "unitPriceCents",
  "unitPriceUnit",
  "validFrom",
  "validTo",
  "storeScope",
  "conditions",
  "category",
  "flags",
  "detail",
  "fingerprint",
  "decision",
  "field",
  "value",
  "note",
] as const;
const RECORD_COLUMNS = ["name", "brand", "variant", "priceCents", "regularPriceCents", "discountPercent", "loyaltyRequired", "loyaltyPriceCents", "packQuantity", "packUnit", "packCount", "unitPriceCents", "unitPriceUnit", "validFrom", "validTo", "storeScope", "conditions", "category"] as const;

const fieldValue = (f: Record<string, unknown>, k: string) => {
  const x = f[k];
  return x && typeof x === "object" && "value" in x ? (x as { value: unknown }).value : x;
};

/** 16 hex chars over exactly the record values the sheet shows; a reviewer decision is only valid for the record as exported. */
const rowFingerprint = (f: Record<string, unknown>) =>
  crypto.createHash("sha256").update(JSON.stringify(RECORD_COLUMNS.map((k) => fieldValue(f, k) ?? null))).digest("hex").slice(0, 16);

export function exportReviewCsv(root: string, runId: string): string {
  const dir = runDir(root, readRunState(root, runId).runId);
  const items = JSON.parse(fs.readFileSync(path.join(dir, "review.json"), "utf8")) as ReviewItem[];
  const rows = [CSV_COLUMNS.join(",")];
  for (const it of items) {
    const f = it.fields;
    const invalid = it.kind === "invalid_record";
    const vals: Record<string, unknown> = {
      key: it.key,
      groupId: it.groupId,
      pdfPage: it.pdfPageIndex >= 0 ? it.pdfPageIndex + 1 : "",
      printedPage: it.printedPageLabel ?? "",
      kind: it.kind,
      reason: it.reason,
      question: it.question,
      flags: (it.flags ?? []).join("; "),
      detail: invalid ? `line ${String(f.line)}: ${String(f.problem)} | ${String(f.excerpt)}` : "",
      decision: "",
      field: "",
      value: "",
      note: "",
    };
    if (!invalid) {
      for (const k of RECORD_COLUMNS) vals[k] = fieldValue(f, k);
      vals.fingerprint = rowFingerprint(f);
    }
    rows.push(CSV_COLUMNS.map((k) => csvCell(vals[k])).join(","));
  }
  return rows.join("\r\n") + "\r\n";
}


/** Review reasons a reviewer cannot accept away: the record stays in review until it is rejected or re-extracted. */
const NOT_ACCEPTABLE: Record<string, string> = {
  text_looks_like_instructions: "text that reads like an instruction can only be rejected (PDF text is untrusted data)",
  page_size_unknown: "an offer without a known PDF page size cannot be placed; reject it or re-run the extraction with page sizes",
};

/**
 * Turns reviewer decisions (the exported CSV with `decision` = accept|reject and/or `field` + `value`) into
 * overrides appended to the run's `overrides.jsonl`. Only keys of this run's review queue are accepted.
 */
export function applyReview(root: string, runId: string, file: string, by: string, at = new Date().toISOString()): { applied: number; problems: string[] } {
  const dir = runDir(root, readRunState(root, runId).runId);
  const items = JSON.parse(fs.readFileSync(path.join(dir, "review.json"), "utf8")) as ReviewItem[];
  const known = new Map(items.map((it) => [it.key, it]));
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  const header = (rows.shift() ?? []).map((h) => h.trim());
  const col = (r: string[], name: string) => {
    const i = header.indexOf(name);
    return i < 0 ? "" : unescapeCell((r[i] ?? "").trim());
  };
  const problems: string[] = [];
  const out: string[] = [];
  rows.forEach((r, i) => {
    const key = col(r, "key");
    const it = known.get(key);
    const row = `row ${i + 2}`;
    if (!it) {
      problems.push(`${row}: key ${cleanText(key, 80) || "(empty)"} is not in the review queue of ${runId}`);
      return;
    }
    // a row is applied entirely or not at all
    const lines: string[] = [];
    const rowProblems: string[] = [];
    const pdfSha256 = key.split(":")[0];
    const note = cleanText(col(r, "note"), 200);
    const decision = col(r, "decision").toLowerCase();
    const field = col(r, "field");
    if (it.kind === "invalid_record" && (field || decision === "accept"))
      rowProblems.push(`${row}: an invalid records.jsonl line can only be rejected (or fixed by re-running the extraction)`);
    else if (it.kind !== "invalid_record" && (field || decision === "accept") && col(r, "fingerprint") !== rowFingerprint(it.fields))
      rowProblems.push(`${row}: record changed since review export (or the fingerprint column is missing); re-export the review sheet`);
    else if (decision === "accept" && it.reason in NOT_ACCEPTABLE)
      // an accept would be recorded and then ignored by the next run, leaving the item pending without a word
      rowProblems.push(`${row}: ${NOT_ACCEPTABLE[it.reason]}`);
    else if (field) {
      if (field === "state") rowProblems.push(`${row}: use the decision column to accept or reject`);
      else if (!(RECORD_COLUMNS as readonly string[]).includes(field))
        // M3: a reviewer may only correct what the exported sheet showed (origin, qualityMarks, ... are not columns)
        rowProblems.push(`${row}: unknown field "${cleanText(field, 40) ?? ""}" (not a column of the review sheet; allowed: ${RECORD_COLUMNS.join(", ")})`);
      else {
        const v = parseOverrideValue(field, col(r, "value"));
        if (v.ok) lines.push(JSON.stringify({ pdfSha256, groupId: it.groupId, field, value: v.value, by, at, note }));
        else rowProblems.push(`${row}: ${v.error}`);
      }
    }
    if (decision === "accept" || decision === "reject")
      lines.push(JSON.stringify({ pdfSha256, groupId: it.groupId, field: "state", value: decision === "accept" ? "verified" : "rejected", by, at, note }));
    else if (decision) rowProblems.push(`${row}: decision must be accept or reject`);
    if (rowProblems.length) problems.push(...rowProblems);
    else out.push(...lines);
  });
  if (out.length) fs.appendFileSync(path.join(dir, OVERRIDES_FILE), out.join("\n") + "\n");
  return { applied: out.length, problems };
}
