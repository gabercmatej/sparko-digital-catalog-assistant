/**
 * `ingest validate <runId>` (quality report) and `ingest review <runId> --html` (static review page) for a run.
 * Both only read the run (and re-run the dataset validation on its work copy); nothing is published or changed
 * outside the run directory.
 */
import fs from "node:fs";
import path from "node:path";
import { parseTexts, readVersionTexts, splitChecks, type Texts, validateDataset, type ValidationSplit } from "./dataset";
import { webpSize, writeAtomic, writeJson } from "./fsutil";
import { assetFile, DATA_FILES, publicDir, runDir } from "./paths";
import { CSV_COLUMNS, exportReviewCsv, parseCsv, readRunState, type RunState } from "./pipeline";
import { matchConfidence } from "../../../src/lib/catalog/identity";
import type { Product } from "../../../src/lib/types";
import { type ExtractionRecord, packOf, readExtraction, type ReviewItem } from "./records";
import { buildReviewHtml, type ReviewHtmlItem, type ReviewHtmlPage } from "./reviewHtml";
import type { Check } from "./types";

const out = (s: RunState, step: keyof RunState["steps"]) => (s.steps[step].output ?? {}) as Record<string, unknown>;
const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : null);
const reason = (flag: string) => flag.split(":")[0];

function count<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const m: Record<string, number> = {};
  for (const x of xs) m[key(x)] = (m[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function loadRecords(dir: string, s: RunState): ExtractionRecord[] {
  const ex = s.steps.extract.output?.dir as string | undefined;
  if (!ex || !fs.existsSync(path.join(dir, ex, "records.jsonl"))) return [];
  return readExtraction(path.join(dir, ex)).records;
}

export type Quality = {
  schema: "sparko.ingest.quality/1";
  runId: string;
  status: RunState["status"];
  verdict: "blocked" | "needs_review" | "ready_for_audit";
  catalogId: string | null;
  source: string;
  base: string | null;
  version: string | null;
  extraction: Record<string, unknown>;
  records: { total: number; byState: Record<string, number>; byKind: Record<string, number>; autoAccepted: number; review: number; rejected: number; nonPriced: number; manualReviewSharePct: number | null };
  checks: { failingRules: Record<string, number>; uncertainFlags: Record<string, number> };
  evidence: { acceptedWithPriceEvidence: number; accepted: number; coveragePct: number | null };
  images: { byQuality: Record<string, number>; bySelected: Record<string, number>; decided: number; needsReview: number } | null;
  validity: Record<string, unknown>;
  /** factual = ids, prices, dates, identities, audit; visual = image metadata, image quality, decisions, assets (reported separately) */
  validation: { passed: boolean | null; failed: string[]; factual: ValidationSplit | null; visual: ValidationSplit | null };
  gate: { publishable: boolean; reasons: string[]; warnings: string[] };
  failedSteps: { step: string; error: string | null }[];
};

/** Builds the quality report, writes `quality.json` + `quality.md` into the run directory and returns it. */
export function qualityReport(root: string, runId: string): Quality {
  const s = readRunState(root, runId);
  const dir = runDir(root, runId);
  const recs = loadRecords(dir, s);
  const counts = (out(s, "normalise").counts ?? {}) as Record<string, number>;
  const verified = recs.filter((r) => r.state === "verified");
  const withEvidence = verified.filter((r) => (r.fields.priceCents?.evidence ?? []).some((e) => Array.isArray(e.bbox)));
  // a fresh validation of the run's work copy (assets may have been added since the run)
  let validation: Quality["validation"] = { passed: null, failed: ["not assembled yet"], factual: null, visual: null };
  const work = path.join(dir, "work");
  if (DATA_FILES.every((f) => fs.existsSync(path.join(work, f)))) {
    const texts = Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(work, f), "utf8")])) as Texts;
    const base = s.base ? parseTexts(readVersionTexts(root, s.base)) : null;
    const staged = path.join(dir, "public");
    const checks: Check[] = validateDataset(root, parseTexts(texts), base, fs.existsSync(staged) ? [staged] : []);
    validation = { passed: checks.every((c) => c.pass), failed: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`), ...splitChecks(checks) };
  }
  const assets = fs.existsSync(path.join(dir, "assets.json"))
    ? (JSON.parse(fs.readFileSync(path.join(dir, "assets.json"), "utf8")) as { products: Record<string, { quality: string; selected?: string | null; decision?: string }> })
    : null;
  const gate = out(s, "publish_gate") as { publishable?: boolean; reasons?: string[]; warnings?: string[] };
  const failedSteps = Object.entries(s.steps)
    .filter(([, st]) => st.status === "failed")
    .map(([step, st]) => ({ step, error: st.error }));
  const review = counts.review ?? 0;
  const q: Quality = {
    schema: "sparko.ingest.quality/1",
    runId,
    status: s.status,
    verdict: failedSteps.length || validation.passed === false ? "blocked" : review > 0 || !gate.publishable ? "needs_review" : "ready_for_audit",
    catalogId: (out(s, "checksum").catalogId as string | undefined) ?? null,
    source: path.basename(s.source),
    base: s.base,
    version: (out(s, "assemble").version as string | undefined) ?? null,
    extraction: {
      pages: out(s, "extract").pages ?? null,
      pipelineVersion: out(s, "extract").pipelineVersion ?? null,
      ms: out(s, "extract").ms ?? null,
      pagesResumed: out(s, "extract").pagesResumed ?? null,
      renderCached: out(s, "render").cached ?? null,
      renderMs: out(s, "render").ms ?? null,
      partial: out(s, "extract").partial ?? null,
    },
    records: {
      total: recs.length,
      byState: count(recs, (r) => r.state),
      byKind: count(recs, (r) => r.kind),
      autoAccepted: counts.accepted ?? 0,
      review,
      rejected: counts.rejected ?? 0,
      nonPriced: counts.nonPriced ?? 0,
      manualReviewSharePct: pct(review, (counts.accepted ?? 0) + review),
    },
    checks: {
      failingRules: count(recs.flatMap((r) => r.checks.filter((c) => !c.pass)), (c) => c.rule),
      uncertainFlags: count(recs.flatMap((r) => r.flags ?? []), reason),
    },
    evidence: { acceptedWithPriceEvidence: withEvidence.length, accepted: verified.length, coveragePct: pct(withEvidence.length, verified.length) },
    images: assets
      ? {
          byQuality: count(Object.values(assets.products), (p) => p.quality),
          bySelected: count(Object.values(assets.products), (p) => p.selected ?? "none"),
          decided: Object.values(assets.products).filter((p) => p.decision).length,
          needsReview: Object.values(assets.products).filter((p) => p.quality === "needs_review" || p.quality === "missing").length,
        }
      : null,
    validity: out(s, "validity"),
    validation,
    gate: { publishable: gate.publishable === true, reasons: gate.reasons ?? [], warnings: gate.warnings ?? [] },
    failedSteps,
  };
  writeJson(path.join(dir, "quality.json"), q);
  writeAtomic(path.join(dir, "quality.md"), qualityMarkdown(q));
  return q;
}

function qualityMarkdown(q: Quality): string {
  const kv = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  const lines = [
    `# Quality report ${q.runId}`,
    "",
    `- Verdict: **${q.verdict}** (run ${q.status}); catalog ${q.catalogId ?? "?"} from \`${q.source}\`; base ${q.base ?? "none"}; version ${q.version ?? "-"}`,
    `- Extraction: ${q.extraction.pages ?? "?"} pages, ${q.extraction.ms ?? "?"} ms, pages resumed from cache ${listOrNone(q.extraction.pagesResumed)}; render cached ${q.extraction.renderCached ?? "?"}`,
    `- Records ${q.records.total}: ${kv(q.records.byState)}; auto-accepted ${q.records.autoAccepted}, review ${q.records.review} (${q.records.manualReviewSharePct ?? "-"} % of priced), rejected ${q.records.rejected}, non-priced ${q.records.nonPriced}`,
    `- Failing checks: ${kv(q.checks.failingRules)}`,
    `- Uncertain flags: ${kv(q.checks.uncertainFlags)}`,
    `- Price evidence (bbox) on accepted records: ${q.evidence.acceptedWithPriceEvidence}/${q.evidence.accepted} (${q.evidence.coveragePct ?? "-"} %)`,
    `- Product images: ${q.images ? `${kv(q.images.byQuality)}; accepted candidate ${kv(q.images.bySelected)}; reviewed decisions applied ${q.images.decided}` : "not staged (extract-run source)"}`,
    `- Validation (fresh): ${q.validation.passed === null ? "not assembled" : q.validation.passed ? "passed" : "FAILED"}`,
    `  - factual (ids, prices, dates, audit): ${splitLine(q.validation.factual)}`,
    `  - visual (image metadata, quality, decisions, assets): ${splitLine(q.validation.visual)}`,
    `- Publishable: ${q.gate.publishable ? "yes (after audit; publishing is a separate, authorised step)" : "no"}`,
  ];
  if (q.failedSteps.length) lines.push("", "## Failed steps", "", ...q.failedSteps.map((f) => `- ${f.step}: ${f.error}`));
  if (q.validation.failed.length && q.validation.passed === false) lines.push("", "## Failed checks", "", ...q.validation.failed.map((f) => `- ${f}`));
  if (q.gate.reasons.length) lines.push("", "## Not publishable because", "", ...q.gate.reasons.map((r) => `- ${r}`));
  if (q.gate.warnings.length) lines.push("", "## Warnings", "", ...q.gate.warnings.map((r) => `- ${r}`));
  return lines.join("\n") + "\n";
}

const REQUIRED: Record<string, string[]> = { priced_offer: ["name", "priceCents", "validFrom", "validTo"] };
const value = (f: unknown) => (f && typeof f === "object" && "value" in f ? (f as { value: unknown }).value : f);

/**
 * Writes `<run>/review.html` (static, self-contained apart from images copied next to it into `review-assets/`).
 * Every value is untrusted PDF text: reviewHtml.ts renders it via textContent only.
 */
function splitLine(v: ValidationSplit | null): string {
  return v === null ? "not assembled" : v.passed ? "passed" : `FAILED (${v.failed.join(", ")})`;
}

function listOrNone(v: unknown): string {
  return Array.isArray(v) ? (v.length ? v.join(", ") : "none") : v == null ? "?" : String(v);
}

const PRODUCT_ID_RE = /^[a-z0-9][a-z0-9-]{0,159}$/;

/** groupId -> staged normalised product image (from the run's assets step), if any. */
function stagedProductImages(dir: string): Map<string, { productId: string; quality: string }> {
  const m = new Map<string, { productId: string; quality: string }>();
  try {
    const a = JSON.parse(fs.readFileSync(path.join(dir, "assets.json"), "utf8")) as { products?: Record<string, { groupId?: string; quality?: string }> };
    for (const [pid, v] of Object.entries(a.products ?? {})) if (v.groupId && PRODUCT_ID_RE.test(pid)) m.set(v.groupId, { productId: pid, quality: v.quality ?? "acceptable_source" });
  } catch {
    /* no assets step yet: no normalised images */
  }
  return m;
}

function stagedImage(s: { productId: string; quality: string } | undefined, dir: string, assetsOut: string): { imageSrc: string | null; imageQuality: string | null } {
  if (!s) return { imageSrc: null, imageQuality: null };
  const from = path.join(dir, "public", "products", `${s.productId}.webp`);
  if (!fs.existsSync(from)) return { imageSrc: null, imageQuality: s.quality };
  fs.copyFileSync(from, path.join(assetsOut, "products", `${s.productId}.webp`));
  return { imageSrc: `review-assets/products/${s.productId}.webp`, imageQuality: s.quality };
}

/** Products of the run's draft dataset (base + this edition); empty before the identity step. */
function knownProducts(dir: string): Product[] {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, "work", "catalog.json"), "utf8")) as { products?: Product[] };
    return Array.isArray(c.products) ? c.products : [];
  } catch {
    return [];
  }
}

/**
 * Existing products the reviewer may mean: exact identity first, then probable (same family, other variant/pack).
 * Shown as hints only; nothing is merged from here (only exact identity merges, in the pipeline).
 */
export function alternativesFor(fields: Record<string, unknown>, products: Product[], max = 5): { label: string; detail: string }[] {
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  if (!name) return [];
  const input = {
    name,
    brand: typeof fields.brand === "string" && fields.brand.trim() ? fields.brand.trim() : null,
    descriptor: typeof fields.variant === "string" && fields.variant.trim() ? fields.variant.trim() : null,
    packSize: packOf(fields)?.packSize ?? "",
  };
  const out: { label: string; detail: string; rank: number }[] = [];
  for (const p of products) {
    const m = matchConfidence(input, { name: p.name, brand: p.brand ?? null, descriptor: p.descriptor ?? null, packSize: p.packSize ?? "" });
    if (m === "none") continue;
    out.push({ label: m === "exact" ? "exact match" : "probable (other variant/pack)", detail: `${p.id} · ${[p.brand, p.name, p.descriptor, p.packSize].filter(Boolean).join(" ")}`, rank: m === "exact" ? 0 : 1 });
  }
  return out
    .sort((a, b) => a.rank - b.rank || a.detail.localeCompare(b.detail))
    .slice(0, max)
    .map(({ label, detail }) => ({ label, detail }));
}

export function writeReviewPage(root: string, runId: string): { file: string; items: number; pages: number } {
  const s = readRunState(root, runId);
  const dir = runDir(root, runId);
  if (!fs.existsSync(path.join(dir, "review.json"))) throw new Error(`run ${runId} has no review queue yet (run it first)`);
  const items = JSON.parse(fs.readFileSync(path.join(dir, "review.json"), "utf8")) as ReviewItem[];
  const recs = new Map(loadRecords(dir, s).map((r) => [r.source.groupId, r]));
  const csv = parseCsv(exportReviewCsv(root, runId));
  const header = csv[0] ?? [];
  const rows = new Map(csv.slice(1).map((r) => [r[0], Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]))]));
  const catalogId = (out(s, "checksum").catalogId as string | undefined) ?? (out(s, "identity").catalogId as string | undefined) ?? "unknown";
  const assetsOut = path.join(dir, "review-assets");
  fs.mkdirSync(path.join(assetsOut, "pages"), { recursive: true });
  fs.mkdirSync(path.join(assetsOut, "crops"), { recursive: true });
  fs.mkdirSync(path.join(assetsOut, "products"), { recursive: true });
  const staged = stagedProductImages(dir);
  const known = knownProducts(dir);
  const roots = [path.join(dir, "public"), publicDir(root)];
  const pages: ReviewHtmlPage[] = [];
  for (const idx of [...new Set(items.map((i) => i.pdfPageIndex).filter((i) => i >= 0))].sort((a, b) => a - b)) {
    const name = `page-${String(idx + 1).padStart(2, "0")}.webp`;
    const from = assetFile(roots, `/catalog/${catalogId}/pages/${name}`);
    if (!fs.existsSync(from)) continue;
    fs.copyFileSync(from, path.join(assetsOut, "pages", name));
    const size = webpSize(from);
    if (size) pages.push({ pdfPageIndex: idx, src: `review-assets/pages/${name}`, width: size.width, height: size.height });
  }
  const cache = out(s, "extract").cache as string | undefined;
  const htmlItems: ReviewHtmlItem[] = items.map((it) => {
    const r = recs.get(it.groupId);
    const ps = r?.source.pageSize;
    const b = r?.source.groupBbox;
    let cropSrc: string | null = null;
    const hash = r?.packshot?.contentHash;
    if (cache && hash && /^[0-9a-f]{64}$/.test(hash)) {
      const from = path.join(root, cache, "crops", `${hash}.png`);
      if (fs.existsSync(from)) {
        fs.copyFileSync(from, path.join(assetsOut, "crops", `${hash}.png`));
        cropSrc = `review-assets/crops/${hash}.png`;
      }
    }
    const fields = Object.fromEntries(Object.entries(it.fields).map(([k, v]) => [k, value(v)]));
    return {
      key: it.key,
      groupId: it.groupId,
      pdfPageIndex: it.pdfPageIndex,
      printedPageLabel: it.printedPageLabel ?? null,
      kind: it.kind,
      reason: it.reason,
      question: it.question,
      flags: it.flags ?? [],
      bbox: ps && b ? { x: b[0] / ps.width, y: b[1] / ps.height, width: (b[2] - b[0]) / ps.width, height: (b[3] - b[1]) / ps.height } : null,
      cropSrc,
      fields,
      missing: (REQUIRED[it.kind] ?? []).filter((k) => fields[k] == null || fields[k] === ""),
      conflicts: (r?.checks ?? []).filter((c) => !c.pass).map((c) => `${c.rule}${c.detail ? `: ${c.detail}` : ""}`),
      confidence: typeof r?.fields.priceCents?.confidence === "number" ? r.fields.priceCents.confidence : null,
      ...stagedImage(staged.get(it.groupId), dir, assetsOut),
      alternatives: alternativesFor(fields, known),
      csvRow: rows.get(it.key) ?? Object.fromEntries(CSV_COLUMNS.map((c) => [c, ""])),
    };
  });
  const html = buildReviewHtml({
    runId,
    catalogId,
    sourceFile: path.basename(s.source),
    generatedAt: new Date().toISOString(),
    columns: CSV_COLUMNS,
    pages,
    items: htmlItems,
    applyCommand: `npm run ingest -- review ${runId} --apply <downloaded.csv> --by <name>`,
  });
  const file = path.join(dir, "review.html");
  writeAtomic(file, html);
  return { file, items: htmlItems.length, pages: pages.length };
}
