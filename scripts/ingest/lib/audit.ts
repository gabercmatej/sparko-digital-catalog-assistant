/**
 * Human audit of auto-accepted offers before publish (review finding C4).
 *
 * The population of a version is every offer that is new or changed against the version `publish` would replace
 * (the pointer's current version). `ingest audit <v> --export` writes, by default, the WHOLE population: every new or
 * changed offer is checked by a person (A-03: 3 of 17 auto-verified INTERSPAR records had a wrong validTo). The
 * explicit `--n <N>` option lowers that to a deterministic, seeded, page-stratified sample of at least N plus every
 * extractor-flagged offer (a population of ≤ N offers is still exported whole); the chosen N is logged with the sign-off.
 * A person checks each row against the PDF and `ingest audit <v> --apply <file> --by <name>` records the sign-off
 * in an append-only log beside the version (`datasets/audit/<v>/log.jsonl`); the version itself is never changed.
 * Any `wrong` or `reject` row fails the audit; the corrections are written as an overrides file for the run that
 * built the version, and the corrected run produces a NEW version that needs its own audit.
 *
 * The sprint 6 live version predates the CLI and is grandfathered explicitly by id and content digest (LEGACY_VERSIONS).
 *
 * Image-only snapshots (`ingest snapshot-images`, S7 D7): a version whose files differ from an audited (or legacy) base
 * ONLY in product image metadata (and the image-derived placement geometry) carries an `image-snapshot` entry instead
 * of a sign-off. It is not an offer audit: its status (`image_only`) is valid only while the files still hash to the
 * recorded digest, the base is itself an audited/legacy release, and the image-only proof (lib/imageonly.ts) still
 * holds between the two. Any offer change needs a normal human audit.
 */
import fs from "node:fs";
import path from "node:path";
import type { Catalog, Offer, Placement, Product } from "../../../src/lib/types";
import { filesDigest, listVersions, parseTexts, readPointer, readVersionTexts, readManifest } from "./dataset";
import { sha256, writeAtomic } from "./fsutil";
import { imageOnlyProof } from "./imageonly";
import { datasetsDir, RUN_ID_RE, VERSION_RE } from "./paths";
import { cleanText, OVERRIDE_FIELDS, parseOverrideValue } from "./records";
import type { Loaded, SourceOffer } from "./types";

/**
 * Versions that went live before the audit gate existed. Grandfathered by id, never by weakening the gate. R6-04: the
 * exemption is bound to the full sha256 of the files (`filesDigest`), not only to the id: a directory with the
 * grandfathered name but other bytes (files and manifest rewritten together) is not legacy and needs a human audit.
 */
export const LEGACY_VERSIONS: Readonly<Record<string, { marker: string; filesSha256: string }>> = {
  "20261207-f4075a9704df": { marker: "legacy-import", filesSha256: "f4075a9704dfab12e68cbaf10c874245a1e141c9f43e853d0d8cf808b0130127" },
};

/** The legacy marker of `version` if it is grandfathered and its files are still exactly the grandfathered bytes. */
export function legacyMarker(root: string, version: string): string | null {
  const l = LEGACY_VERSIONS[version];
  if (!l || !listVersions(root).includes(version)) return null;
  return filesDigest(readVersionTexts(root, version)) === l.filesSha256 ? l.marker : null;
}

/** Default audit size: the whole population (100 %). Lower it only explicitly, per export, with `--n <N>`. */
export const DEFAULT_SAMPLE = "all" as const;

export const AUDIT_COLUMNS = [
  "offerId",
  "catalog",
  "page",
  "name",
  "brand",
  "pack",
  "price",
  "regularPrice",
  "discount",
  "loyalty",
  "validFrom",
  "validTo",
  "state",
  "flags",
  "evidence",
  "decision",
  "field",
  "value",
  "note",
] as const;

export const auditDir = (root: string, version: string) => path.join(datasetsDir(root), "audit", version);
export const auditLogPath = (root: string, version: string) => path.join(auditDir(root, version), "log.jsonl");
/** The manifest's reference to the log (relative to datasets/). */
export const auditLogRef = (version: string) => `audit/${version}/log.jsonl`;

// ------------------------------------------------------------------ csv (shared with the review sheet)

/** Spreadsheet formula injection: a cell starting with = + - @ TAB CR is prefixed with an apostrophe. */
export function csvCell(v: unknown): string {
  let s = v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim()));
}

export const unescapeCell = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s);

// ------------------------------------------------------------------ runs (read directly: no dependency on the pipeline module)

export type RunInfo = {
  runId: string;
  dir: string;
  updatedAt: string;
  catalogId: string | null;
  pendingReview: number;
  invalidRecords: number;
};

/** Runs whose `assemble` step wrote `version` into datasets/, newest first. */
export function runsForVersion(root: string, version: string): RunInfo[] {
  const dir = path.join(root, ".ingest", "runs");
  if (!fs.existsSync(dir)) return [];
  const out: RunInfo[] = [];
  for (const n of fs.readdirSync(dir)) {
    if (!RUN_ID_RE.test(n)) continue;
    const runDir = path.join(dir, n);
    let s: { updatedAt?: string; steps?: Record<string, { output?: Record<string, unknown> | null }> };
    try {
      s = JSON.parse(fs.readFileSync(path.join(runDir, "run.json"), "utf8"));
    } catch {
      continue;
    }
    const asm = s.steps?.assemble?.output;
    if (!asm || asm.version !== version || asm.inDatasets !== true) continue;
    let items: { kind?: string }[] = [];
    try {
      items = JSON.parse(fs.readFileSync(path.join(runDir, "review.json"), "utf8"));
    } catch {
      /* no review step yet */
    }
    const invalid = items.filter((it) => it.kind === "invalid_record").length;
    out.push({
      runId: n,
      dir: runDir,
      updatedAt: s.updatedAt ?? "",
      catalogId: (s.steps?.identity?.output?.catalogId as string | undefined) ?? null,
      pendingReview: items.length - invalid,
      invalidRecords: invalid,
    });
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Extractor flags per `catalogId:groupId` from the runs that built `version`. */
function flagsOf(root: string, version: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of runsForVersion(root, version)) {
    try {
      const norm = JSON.parse(fs.readFileSync(path.join(r.dir, "normalised.json"), "utf8")) as { candidates?: { catalogId: string; groupId: string; flags?: string[] }[] };
      for (const c of norm.candidates ?? []) if (c.flags?.length && !m.has(`${c.catalogId}:${c.groupId}`)) m.set(`${c.catalogId}:${c.groupId}`, c.flags);
    } catch {
      /* run without normalise output */
    }
  }
  return m;
}

// ------------------------------------------------------------------ population + sample

export type AuditRow = {
  offerId: string;
  catalogId: string;
  page: number | null;
  status: "new" | "changed";
  offer: Offer;
  product: Product | undefined;
  source: SourceOffer | undefined;
  flags: string[];
  groupId: string | null;
};

type Indexed = { offers: Map<string, Offer>; products: Map<string, Product>; placements: Map<string, Placement>; catalogs: Map<string, Catalog>; sources: Record<string, SourceOffer> };

function index(d: Loaded): Indexed {
  const placements = new Map<string, Placement>();
  for (const p of [...d.catalog.placements, ...d.historical.placements]) if (!placements.has(p.offerId)) placements.set(p.offerId, p);
  return {
    offers: new Map([...d.catalog.offers, ...d.historical.offers].map((o) => [o.id, o])),
    products: new Map([...d.catalog.products, ...d.historical.products].map((p) => [p.id, p])),
    placements,
    catalogs: new Map([...d.catalog.catalogs, ...d.historical.catalogs].map((c) => [c.id, c])),
    sources: { ...d.historicalSources.offers, ...d.sources.offers },
  };
}

const groupOf = (s: SourceOffer | undefined) => /group ([^)]+)\)\s*$/.exec(s?.verificationMethod ?? "")?.[1] ?? null;

export type Population = { version: string; base: string | null; rows: AuditRow[]; sha256: string };

/** Offers of `version` that are new or changed against `base` (default: the pointer's current version). */
export function auditPopulation(root: string, version: string, base: string | null = readPointer(root)?.current ?? null): Population {
  const next = index(parseTexts(readVersionTexts(root, version)));
  const prev = base && base !== version ? index(parseTexts(readVersionTexts(root, base))) : null;
  const flags = flagsOf(root, version);
  const rows: AuditRow[] = [];
  for (const o of next.offers.values()) {
    const before = prev?.offers.get(o.id);
    if (prev && before && JSON.stringify(before) === JSON.stringify(o)) continue;
    if (!prev && base === version) continue; // a version compared with itself has nothing new
    const source = next.sources[o.id];
    const groupId = groupOf(source);
    rows.push({
      offerId: o.id,
      catalogId: o.catalogId,
      page: next.placements.get(o.id)?.pdfPageNumber ?? null,
      status: before ? "changed" : "new",
      offer: o,
      product: next.products.get(o.productId),
      source,
      flags: groupId ? (flags.get(`${o.catalogId}:${groupId}`) ?? []) : [],
      groupId,
    });
  }
  rows.sort((a, b) => a.catalogId.localeCompare(b.catalogId) || (a.page ?? 0) - (b.page ?? 0) || a.offerId.localeCompare(b.offerId));
  const sha = sha256(rows.map((r) => `${r.offerId}\t${JSON.stringify(r.offer)}`).join("\n"));
  return { version, base, rows, sha256: sha };
}

/** Deterministic PRNG (mulberry32) from a hex seed. */
function prng(seedHex: string): () => number {
  let a = parseInt(seedHex.slice(0, 8) || "0", 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rnd: () => number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export const defaultSeed = (version: string) => sha256(`sparko-audit:${version}`).slice(0, 16);

/**
 * ≤ n offers: all of them. Otherwise a seeded sample stratified by catalog + PDF page (strata visited round-robin in a
 * seeded order, one random offer per stratum per round) until n are drawn, plus every extractor-flagged offer.
 */
export function selectSample<T extends { offerId: string; catalogId: string; page: number | null; flags: string[] }>(rows: T[], n: number, seed: string): T[] {
  if (rows.length <= n) return [...rows];
  const rnd = prng(seed);
  const strata = new Map<string, T[]>();
  for (const r of rows) {
    const k = `${r.catalogId}:${r.page ?? "-"}`;
    strata.set(k, [...(strata.get(k) ?? []), r]);
  }
  const queues = shuffle([...strata.keys()].sort(), rnd).map((k) => shuffle(strata.get(k)!, rnd));
  const picked = new Set<string>();
  while (picked.size < n) {
    for (const q of queues) {
      const r = q.shift();
      if (r) picked.add(r.offerId);
      if (picked.size >= n) break;
    }
  }
  for (const r of rows) if (r.flags.length) picked.add(r.offerId);
  return rows.filter((r) => picked.has(r.offerId));
}

// ------------------------------------------------------------------ log

export type ExportEntry = { type: "export"; at: string; version: string; base: string | null; seed: string; n: number; sampleSize: number; populationSize: number; populationSha256: string; flagged: number };
export type SignoffEntry = {
  type: "signoff";
  version: string;
  base: string | null;
  by: string;
  at: string;
  seed: string;
  n: number;
  sampleSize: number;
  populationSize: number;
  populationSha256: string;
  ok: number;
  wrong: number;
  rejected: number;
  passed: boolean;
  fileSha256: string;
  file: string;
  corrections: string | null;
};
/** S7 D7: the record of an image-only snapshot (no offer data changed). Not a human offer audit. */
export type ImageSnapshotEntry = {
  type: "image-snapshot";
  at: string;
  version: string;
  base: string;
  by: string;
  filesSha256: string;
  baseFilesSha256: string;
  productsChanged: number;
  imageFieldsChanged: number;
  productImageFields: number;
  placementGeometry: number;
  byField: Record<string, number>;
  note: string;
};
export type AuditEntry = ExportEntry | SignoffEntry | ImageSnapshotEntry;

export function readAuditLog(root: string, version: string): AuditEntry[] {
  const f = auditLogPath(root, version);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as AuditEntry);
}

/** Append-only: an entry is added at the end, nothing before it is ever rewritten. */
function appendLog(root: string, version: string, e: AuditEntry): void {
  fs.mkdirSync(auditDir(root, version), { recursive: true });
  fs.appendFileSync(auditLogPath(root, version), JSON.stringify(e) + "\n");
}

/** Appends the image-snapshot record to the log of `entry.version` (append-only, like every audit entry). */
export function recordImageSnapshot(root: string, entry: ImageSnapshotEntry): void {
  appendLog(root, entry.version, entry);
}

// ------------------------------------------------------------------ export

const eur = (c: number | null | undefined) => (c == null ? "" : `${(c / 100).toFixed(2).replace(".", ",")} €`);

function loyaltyOf(o: Offer): string {
  const parts = [o.conditions.spPlusRequired ? "SPAR plus" : "", o.conditions.couponRequired ? "kupon" : "", o.conditions.note ?? ""].filter(Boolean);
  return parts.join("; ");
}

function auditCells(r: AuditRow): Record<(typeof AUDIT_COLUMNS)[number], unknown> {
  const p = r.product;
  const ref = r.source?.verificationMethod ? ` | ${r.source.verificationMethod}` : "";
  return {
    offerId: r.offerId,
    catalog: r.catalogId,
    page: r.page ?? "",
    name: p ? [p.name, p.descriptor].filter(Boolean).join(" ") : "",
    brand: p?.brand ?? "",
    pack: p?.packSize ?? "",
    price: eur(r.offer.priceCents),
    regularPrice: eur(r.offer.regularPriceCents),
    discount: r.offer.discountPercent == null ? "" : `${r.offer.discountPercent} %`,
    loyalty: loyaltyOf(r.offer),
    validFrom: r.offer.validity.from ?? "",
    validTo: r.offer.validity.to ?? "",
    state: `${r.status}; ${r.offer.verification.method ?? r.offer.verification.status}`,
    flags: r.flags.join("; "),
    evidence: `${r.source?.sourceQuote ?? r.offer.sourceQuote ?? ""}${ref}`,
    decision: "",
    field: "",
    value: "",
    note: "",
  };
}

export type AuditExport = { csv: string; entry: ExportEntry; legacy: string | null };

export function exportAudit(root: string, version: string, opts: { n?: number; seed?: string; at?: string } = {}): AuditExport {
  if (!VERSION_RE.test(version) || !listVersions(root).includes(version)) throw new Error(`unknown dataset version ${version}`);
  if (opts.n !== undefined && (!Number.isInteger(opts.n) || opts.n < 1)) throw new Error("--n must be a positive integer");
  const seed = opts.seed ?? defaultSeed(version);
  if (!/^[0-9a-f]{8,64}$/.test(seed)) throw new Error("--seed must be 8-64 lowercase hex characters");
  const pop = auditPopulation(root, version);
  // DEFAULT_SAMPLE "all": n = the population size, so selectSample returns every row (and apply re-derives the same set)
  const n = opts.n ?? Math.max(1, pop.rows.length);
  const sample = selectSample(pop.rows, n, seed);
  const rows = [AUDIT_COLUMNS.join(",")];
  for (const r of sample) {
    const cells = auditCells(r);
    rows.push(AUDIT_COLUMNS.map((k) => csvCell(cells[k])).join(","));
  }
  const entry: ExportEntry = {
    type: "export",
    at: opts.at ?? new Date().toISOString(),
    version,
    base: pop.base,
    seed,
    n,
    sampleSize: sample.length,
    populationSize: pop.rows.length,
    populationSha256: pop.sha256,
    flagged: pop.rows.filter((r) => r.flags.length).length,
  };
  appendLog(root, version, entry);
  return { csv: rows.join("\r\n") + "\r\n", entry, legacy: legacyMarker(root, version) };
}

// ------------------------------------------------------------------ apply

export type AuditApply = { passed: boolean; problems: string[]; entry: SignoffEntry | null; corrections: string | null };

/**
 * Records the auditor's decisions. Every sampled offer must have exactly one row with decision ok | wrong | reject;
 * `wrong` needs `field` (the closed override field set) and the corrected `value`. A sheet with problems records
 * nothing. A sheet with any wrong/reject row is recorded as a FAILED audit, and its corrections are written as an
 * overrides file for the run that built the version (`ingest run --resume <runId> --overrides <file>`).
 */
export function applyAudit(root: string, version: string, file: string, by: string, at = new Date().toISOString()): AuditApply {
  if (!VERSION_RE.test(version) || !listVersions(root).includes(version)) throw new Error(`unknown dataset version ${version}`);
  const who = cleanText(by, 80);
  if (!who || who === "true") throw new Error("--apply needs --by <auditor name>");
  const exp = [...readAuditLog(root, version)].reverse().find((e): e is ExportEntry => e.type === "export");
  if (!exp) throw new Error(`no audit export for ${version}; run \`ingest audit ${version} --export <file>\` first`);
  const pop = auditPopulation(root, version);
  if (pop.sha256 !== exp.populationSha256)
    return { passed: false, problems: [`the offers to audit changed since the export (current version is now ${pop.base ?? "none"}); export a new sheet`], entry: null, corrections: null };
  const sample = selectSample(pop.rows, exp.n, exp.seed);
  const bySample = new Map(sample.map((r) => [r.offerId, r]));

  const bytes = fs.readFileSync(file);
  const rows = parseCsv(bytes.toString("utf8"));
  const header = (rows.shift() ?? []).map((h) => h.trim());
  const problems: string[] = [];
  for (const c of ["offerId", "decision", "field", "value"]) if (!header.includes(c)) problems.push(`column ${c} is missing`);
  const col = (r: string[], name: string) => {
    const i = header.indexOf(name);
    return i < 0 ? "" : unescapeCell((r[i] ?? "").trim());
  };
  const seen = new Set<string>();
  let ok = 0;
  let wrong = 0;
  let rejected = 0;
  const fixes: { r: AuditRow; field: string | null; value: unknown; decision: "wrong" | "reject"; note: string | null }[] = [];
  rows.forEach((r, i) => {
    const row = `row ${i + 2}`;
    const id = col(r, "offerId");
    const s = bySample.get(id);
    if (!s) return void problems.push(`${row}: offer ${cleanText(id, 80) || "(empty)"} is not in the audit sample of ${version}`);
    if (seen.has(id)) return void problems.push(`${row}: offer ${id} appears twice`);
    seen.add(id);
    const decision = col(r, "decision").toLowerCase();
    const field = col(r, "field");
    const note = cleanText(col(r, "note"), 200);
    if (decision === "ok") {
      if (field) problems.push(`${row}: an ok row has no field correction`);
      else ok++;
    } else if (decision === "wrong") {
      if (!field) return void problems.push(`${row}: a wrong row needs field + the corrected value`);
      if (!Object.prototype.hasOwnProperty.call(OVERRIDE_FIELDS, field)) return void problems.push(`${row}: unknown field "${cleanText(field, 40) ?? ""}" (allowed: ${Object.keys(OVERRIDE_FIELDS).join(", ")})`);
      const v = parseOverrideValue(field, col(r, "value"));
      if (!v.ok) return void problems.push(`${row}: ${v.error}`);
      wrong++;
      fixes.push({ r: s, field, value: v.value, decision: "wrong", note });
    } else if (decision === "reject") {
      if (field) return void problems.push(`${row}: a reject row has no field correction`);
      rejected++;
      fixes.push({ r: s, field: null, value: null, decision: "reject", note });
    } else problems.push(`${row}: decision must be ok, wrong or reject`);
  });
  for (const s of sample) if (!seen.has(s.offerId)) problems.push(`offer ${s.offerId} of the sample has no row`);
  if (problems.length) return { passed: false, problems, entry: null, corrections: null };

  const fileSha256 = sha256(bytes);
  const copy = path.join(auditDir(root, version), `${fileSha256.slice(0, 12)}.csv`);
  if (!fs.existsSync(copy)) writeAtomic(copy, bytes);

  let corrections: string | null = null;
  if (fixes.length) {
    const m = readManifest(root, version);
    const pdfOf = new Map(m.catalogs.map((c) => [c.id, c.sourcePdfSha256]));
    // an offer without an extractor group (not built by a run) cannot take an override; the failed sign-off still records it
    const lines = fixes.filter((f) => f.r.groupId).map((f) =>
      JSON.stringify({
        pdfSha256: pdfOf.get(f.r.catalogId) ?? null,
        groupId: f.r.groupId,
        field: f.decision === "reject" ? "state" : f.field,
        value: f.decision === "reject" ? "rejected" : f.value,
        by: who,
        at,
        note: `audit ${version}: ${f.r.offerId}${f.note ? ` — ${f.note}` : ""}`,
      }),
    );
    const run = runsForVersion(root, version)[0];
    const target = run ? path.join(run.dir, `audit-corrections-${fileSha256.slice(0, 12)}.jsonl`) : path.join(auditDir(root, version), `corrections-${fileSha256.slice(0, 12)}.jsonl`);
    writeAtomic(target, lines.join("\n") + "\n");
    corrections = path.relative(root, target).replace(/\\/g, "/");
  }
  const entry: SignoffEntry = {
    type: "signoff",
    version,
    base: pop.base,
    by: who,
    at,
    seed: exp.seed,
    n: exp.n,
    sampleSize: sample.length,
    populationSize: pop.rows.length,
    populationSha256: pop.sha256,
    ok,
    wrong,
    rejected,
    passed: wrong === 0 && rejected === 0,
    fileSha256,
    file: path.relative(datasetsDir(root), copy).replace(/\\/g, "/"),
    corrections,
  };
  appendLog(root, version, entry);
  return { passed: entry.passed, problems: [], entry, corrections };
}

// ------------------------------------------------------------------ status

export type AuditStatus =
  | { state: "legacy"; marker: string }
  | { state: "passed"; entry: SignoffEntry }
  | { state: "missing" }
  | { state: "failed"; entry: SignoffEntry }
  | { state: "stale"; entry: SignoffEntry | ImageSnapshotEntry; reason: string }
  | { state: "image_only"; entry: ImageSnapshotEntry; baseState: "legacy" | "passed" | "image_only" };

/**
 * The status an image-snapshot entry gives `version` (no sign-off exists for it). Valid only if the files are still the
 * recorded bytes, the base is in datasets/ and is itself a release (legacy, passed or image_only, checked recursively),
 * and the image-only proof between base and version still holds.
 */
function imageSnapshotStatus(root: string, version: string, seen: Set<string>): AuditStatus {
  const snap = readAuditLog(root, version)
    .filter((e): e is ImageSnapshotEntry => e.type === "image-snapshot")
    .at(-1);
  if (!snap) return { state: "missing" };
  const stale = (reason: string): AuditStatus => ({ state: "stale", entry: snap, reason });
  if (snap.version !== version) return stale(`the image-snapshot entry names ${snap.version}`);
  const texts = readVersionTexts(root, version);
  if (filesDigest(texts) !== snap.filesSha256) return stale(`the files of ${version} are not the bytes the image-only snapshot recorded`);
  if (!snap.base || snap.base === version || !listVersions(root).includes(snap.base)) return stale(`the image-only base ${snap.base} is not in datasets/`);
  if (seen.has(snap.base)) return stale(`image-only snapshot chain loops at ${snap.base}`);
  const baseTexts = readVersionTexts(root, snap.base);
  if (filesDigest(baseTexts) !== snap.baseFilesSha256) return stale(`the files of the image-only base ${snap.base} changed`);
  const b = releaseStatus(root, snap.base, new Set([...seen, version]));
  if (b.state !== "legacy" && b.state !== "passed" && b.state !== "image_only") return stale(`the image-only base ${snap.base} is not an audited release (${b.state})`);
  const proof = imageOnlyProof(baseTexts, texts);
  if (!proof.ok) return stale(`${proof.problemCount} non-image difference(s) from ${snap.base}`);
  if (proof.imageFieldsChanged === 0) return stale(`no image field differs from ${snap.base}`);
  return { state: "image_only", entry: snap, baseState: b.state };
}

/**
 * A failed sign-off is final for the version (a wrong value is in its immutable files; the fix is a new version with
 * its own audit). Otherwise the latest sign-off must cover exactly the offers that publishing would add or change now.
 */
export function auditStatus(root: string, version: string): AuditStatus {
  const legacy = legacyMarker(root, version);
  if (legacy) return { state: "legacy", marker: legacy };
  const signoffs = readAuditLog(root, version).filter((e): e is SignoffEntry => e.type === "signoff");
  const failed = signoffs.find((e) => !e.passed);
  if (failed) return { state: "failed", entry: failed };
  const last = signoffs.at(-1);
  if (!last) {
    // an image-only snapshot covers publishing it only over its own base (or re-running it while it is current):
    // over any other version its offers would replace offers it was never compared with
    const s = imageSnapshotStatus(root, version, new Set());
    if (s.state !== "image_only") return s;
    const current = readPointer(root)?.current ?? null;
    if (current !== s.entry.base && current !== version)
      return { state: "stale", entry: s.entry, reason: `the image-only snapshot was proven against ${s.entry.base}, the current version is now ${current ?? "none"}` };
    return s;
  }
  const pop = auditPopulation(root, version);
  if (pop.sha256 !== last.populationSha256) return { state: "stale", entry: last, reason: `audited against ${last.base ?? "none"}, the current version is now ${pop.base ?? "none"}` };
  return { state: "passed", entry: last };
}

/**
 * The audit of a version as a release (R6-03): like `auditStatus`, but the population is recomputed against the base
 * the sign-off was made against, not the live pointer, so a version that is already current (its population against
 * itself is empty) still counts as audited. Every command that makes a version current or copies it into src/data
 * (publish re-run, rollback, repair) requires `passed` or `legacy` here.
 */
export function releaseAuditStatus(root: string, version: string): AuditStatus {
  return releaseStatus(root, version, new Set());
}

function releaseStatus(root: string, version: string, seen: Set<string>): AuditStatus {
  const legacy = legacyMarker(root, version);
  if (legacy) return { state: "legacy", marker: legacy };
  const signoffs = readAuditLog(root, version).filter((e): e is SignoffEntry => e.type === "signoff");
  const failed = signoffs.find((e) => !e.passed);
  if (failed) return { state: "failed", entry: failed };
  const last = signoffs.at(-1);
  if (!last) return imageSnapshotStatus(root, version, seen);
  if (last.base && !listVersions(root).includes(last.base)) return { state: "stale", entry: last, reason: `the audit base ${last.base} is no longer in datasets/` };
  const pop = auditPopulation(root, version, last.base);
  if (pop.sha256 !== last.populationSha256) return { state: "stale", entry: last, reason: `the offers ${last.by} audited against ${last.base ?? "none"} no longer match the files of ${version}` };
  return { state: "passed", entry: last };
}
