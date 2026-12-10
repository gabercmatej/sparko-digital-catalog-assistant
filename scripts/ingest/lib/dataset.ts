/**
 * Dataset versions, manifest, pointer, validation and diff (CONTRACTS §4). publish/rollback/repair live in ./release.
 * Nothing is ever deleted; a version directory is immutable once written.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildKnowledge, serializeKnowledge } from "../../catalog/build-knowledge";
import { CATALOG_RETENTION } from "../../../src/config/catalogRetention";
import { canonicalBrand, identityKeyOf } from "../../../src/lib/catalog/identity";
import { createIdResolver, validateAliases } from "../../../src/lib/catalog/resolve";
import { latestValidTo, resolveWindow } from "../../../src/lib/offerPhase";
import { catalogDataSchema, futurePromoDataSchema, historicalDataSchema } from "../../../src/lib/schemas";
import type { Catalog, Offer, Placement, Product } from "../../../src/lib/types";
import { sha256, todayIso, webpSize, writeAtomic, writeJson } from "./fsutil";
import { withLock } from "./lock";
import { assetFile, DATA_FILES, type DataFile, datasetsDir, pointerPath, publicDir, srcDataDir, VERSION_RE, versionDir } from "./paths";
import { decisionViolation, IMAGE_QUALITIES, type ImageQuality, loadImageDecisions } from "./imageDecisions";
import { serializeDataset } from "./serialize";
import { type Check, type DatasetManifest, type DatasetPointer, type Loaded, manifestSchema, pointerSchema } from "./types";

export type Texts = Record<DataFile, string>;

const FILE_KEY: Record<DataFile, keyof Loaded> = {
  "catalog.json": "catalog",
  "historical.json": "historical",
  "product-knowledge.json": "knowledge",
  "catalog-sources.json": "sources",
  "historical-sources.json": "historicalSources",
  "future-promos.json": "futurePromos",
  "id-aliases.json": "aliases",
};

export function parseTexts(texts: Texts): Loaded {
  const out = {} as Record<keyof Loaded, unknown>;
  for (const f of DATA_FILES) out[FILE_KEY[f]] = JSON.parse(texts[f]);
  return out as Loaded;
}

function readTexts(dir: string): Texts {
  const out = {} as Texts;
  for (const f of DATA_FILES) out[f] = fs.readFileSync(path.join(dir, f), "utf8");
  return out;
}

export const readSrcTexts = (root: string) => readTexts(srcDataDir(root));
export const readVersionTexts = (root: string, version: string) => readTexts(versionDir(root, version));

export function fileHashes(texts: Texts): DatasetManifest["files"] {
  const files: DatasetManifest["files"] = {};
  for (const f of DATA_FILES) files[f] = { sha256: sha256(texts[f]), bytes: Buffer.byteLength(texts[f]) };
  return files;
}

/** `YYYYMMDD-<12 hex of sha256 over the sorted "name:sha" lines>`. Same bytes ⇒ same hash part. */
export function computeVersion(texts: Texts, today = todayIso()): string {
  return `${today.replace(/-/g, "")}-${filesDigest(texts).slice(0, 12)}`;
}

/** Full sha256 over the sorted "name:sha" lines of the data files; its first 12 hex are a version id's hash part. */
export function filesDigest(texts: Texts): string {
  const files = fileHashes(texts);
  const lines = Object.keys(files)
    .sort()
    .map((f) => `${f}:${files[f].sha256}`)
    .join("\n");
  return sha256(lines);
}

export function listVersions(root: string): string[] {
  const dir = datasetsDir(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => VERSION_RE.test(n) && fs.existsSync(path.join(dir, n, "manifest.json")))
    .sort();
}

export function readManifest(root: string, version: string): DatasetManifest {
  return manifestSchema.parse(JSON.parse(fs.readFileSync(path.join(versionDir(root, version), "manifest.json"), "utf8")));
}

/** An existing version holding exactly these bytes (reuse instead of minting a duplicate), or null. */
export function findVersionWithSameFiles(root: string, texts: Texts): string | null {
  const want = fileHashes(texts);
  for (const v of listVersions(root)) {
    const m = readManifest(root, v);
    if (DATA_FILES.every((f) => m.files[f]?.sha256 === want[f].sha256)) return v;
  }
  return null;
}

export function gitSha(root: string): string {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "unknown";
  }
}

// ------------------------------------------------------------------ validation

type AllData = { catalogs: Catalog[]; products: Product[]; offers: Offer[]; placements: Placement[] };
const all = (d: Loaded): AllData => ({
  catalogs: [...d.catalog.catalogs, ...d.historical.catalogs],
  products: [...d.catalog.products, ...d.historical.products],
  offers: [...d.catalog.offers, ...d.historical.offers],
  placements: [...d.catalog.placements, ...d.historical.placements],
});

/** Resolved validity window of an offer (offer dates → page rule of its first placement → catalog). */
export function offerWindow(o: Offer, catalog: Catalog | undefined, placement: Placement | undefined) {
  return resolveWindow({
    offer: { from: o.validity.from, to: o.validity.to },
    pdfPage: placement?.pdfPageNumber ?? null,
    pageRules: catalog?.pageRules ?? null,
    catalog: catalog ? { validFrom: catalog.validFrom, validTo: catalog.validTo } : null,
  });
}

function firstPlacements(placements: Placement[]): Map<string, Placement> {
  const m = new Map<string, Placement>();
  for (const p of placements) if (!m.has(p.offerId)) m.set(p.offerId, p);
  return m;
}

/** Every product/offer id of `prev` that no longer resolves in `next` (must be empty to publish). */
export function lostIds(prev: Loaded, next: Loaded): string[] {
  const n = all(next);
  const r = createIdResolver({ productIds: n.products.map((p) => p.id), offers: n.offers, aliases: next.aliases.aliases });
  const p = all(prev);
  return r.resolveSavedIds([...p.products.map((x) => x.id), ...p.offers.map((x) => x.id), ...Object.keys(prev.aliases.aliases)]).unknown;
}

function assetChecks(root: string, d: Loaded, prev: Loaded | null, assetRoots?: string[]): Check[] {
  const roots = [...(assetRoots ?? []), publicDir(root)];
  const file = (src: string) => assetFile(roots, src);
  const prevCatalogs = new Set(prev ? all(prev).catalogs.map((c) => c.id) : []);
  const prevProducts = new Set(prev ? all(prev).products.map((p) => p.id) : []);
  const problems: string[] = [];
  const img = (what: string, im: { src: string; width: number; height: number }) => {
    const size = webpSize(file(im.src));
    if (!size) problems.push(`${what}: missing or not WebP ${im.src}`);
    else if (size.width !== im.width || size.height !== im.height) problems.push(`${what}: ${im.src} is ${size.width}x${size.height}, data says ${im.width}x${im.height}`);
  };
  let checked = 0;
  for (const c of d.catalog.catalogs) {
    if (prevCatalogs.has(c.id)) continue;
    checked++;
    if (!fs.existsSync(file(c.pdfUrl))) problems.push(`${c.id}: pdf missing ${c.pdfUrl}`);
    img(`${c.id} cover`, c.cover);
    for (const pg of c.pages) {
      img(`${c.id} page ${pg.pdfPageNumber}`, pg.image);
      img(`${c.id} thumb ${pg.pdfPageNumber}`, pg.thumb);
    }
  }
  let productsChecked = 0;
  for (const p of d.catalog.products) {
    if (prevProducts.has(p.id)) continue;
    productsChecked++;
    img(`product ${p.id}`, p.image);
  }
  return [
    {
      name: "assets",
      pass: problems.length === 0,
      detail: `${checked} new live catalog(s), ${productsChecked} new live product image(s) checked; ${problems.length} problem(s)${problems.length ? ": " + problems.slice(0, 5).join("; ") : ""}`,
    },
  ];
}

/** Full validation of one dataset. `prev` = the version it replaces (append-only aliases, compatibility, new assets). */
/** S8 image_metadata rule for one live product: src, positive width/height and an explicit image state. */
export const imageMetadataComplete = (p: Product): boolean =>
  typeof p.image?.src === "string" && !!p.image.src && p.image.width > 0 && p.image.height > 0 && IMAGE_QUALITIES.includes(p.image.quality as ImageQuality);

export function validateDataset(root: string, d: Loaded, prev: Loaded | null, assetRoots?: string[]): Check[] {
  const checks: Check[] = [];
  const add = (name: string, problems: string[], ok: string) =>
    checks.push({ name, pass: problems.length === 0, detail: problems.length ? `${problems.length}: ${problems.slice(0, 5).join("; ")}` : ok });

  const schema: string[] = [];
  for (const [name, s, v] of [
    ["catalog", catalogDataSchema, d.catalog],
    ["historical", historicalDataSchema, d.historical],
    ["future-promos", futurePromoDataSchema, d.futurePromos],
  ] as const) {
    const r = s.safeParse(v);
    if (!r.success) for (const i of r.error.issues.slice(0, 3)) schema.push(`${name}.${i.path.join(".")}: ${i.message}`);
  }
  add("schema", schema, "catalog, historical and future-promos match the zod schemas");
  if (schema.length) return checks; // the rest assumes the shapes

  const a = all(d);
  const dup: string[] = [];
  for (const [kind, ids] of [
    ["catalog", a.catalogs.map((x) => x.id)],
    ["product", a.products.map((x) => x.id)],
    ["offer", a.offers.map((x) => x.id)],
    ["placement", a.placements.map((x) => x.id)],
  ] as const) {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) dup.push(`${kind} ${id}`);
      seen.add(id);
    }
  }
  const productIds = new Set(a.products.map((p) => p.id));
  for (const o of a.offers) if (productIds.has(o.id)) dup.push(`offer id equals a product id: ${o.id}`);
  add("unique_ids", dup, `${a.catalogs.length} catalogs, ${a.products.length} products, ${a.offers.length} offers, ${a.placements.length} placements; no duplicate`);

  const ref: string[] = [];
  for (const part of [d.catalog, d.historical]) {
    const cats = new Set(part.catalogs.map((c) => c.id));
    const prods = new Set(part.products.map((p) => p.id));
    const offs = new Set(part.offers.map((o) => o.id));
    for (const o of part.offers) {
      if (!prods.has(o.productId)) ref.push(`offer ${o.id} → product ${o.productId}`);
      if (!cats.has(o.catalogId)) ref.push(`offer ${o.id} → catalog ${o.catalogId}`);
    }
    for (const pl of part.placements) if (!offs.has(pl.offerId) || !cats.has(pl.catalogId)) ref.push(`placement ${pl.id}`);
  }
  const liveOffers = new Set(d.catalog.offers.map((o) => o.id));
  for (const r of d.catalog.recipes) for (const ing of r.ingredients) if (!liveOffers.has(ing.offerId)) ref.push(`recipe ${r.id} → offer ${ing.offerId}`);
  const liveProducts = new Set(d.catalog.products.map((p) => p.id));
  const allCats = new Set(a.catalogs.map((c) => c.id));
  for (const fp of d.futurePromos.promos) if (!liveProducts.has(fp.productId) || !allCats.has(fp.catalogId)) ref.push(`future promo ${fp.id}`);
  add("referential_integrity", ref, "offers, placements, recipes and future promos reference existing rows (within the same file)");

  const ident: string[] = [];
  for (const p of a.products) {
    const want = identityKeyOf({ brand: p.brand ?? null, name: p.name, descriptor: p.descriptor ?? null, packSize: p.packSize });
    if (p.identityKey !== want) ident.push(`${p.id}: identityKey ${p.identityKey} != ${want}`);
    if (p.brand !== canonicalBrand(p.brand)) ident.push(`${p.id}: brand not canonical`);
  }
  add("identity_keys", ident, `${a.products.length} products carry their canonical identityKey and brand`);

  const offerIds = new Set(a.offers.map((o) => o.id));
  const aliasProblems = validateAliases(d.aliases.aliases, productIds, offerIds).map((p) => `${p.alias}: ${p.problem}`);
  if (prev) {
    for (const [k, v] of Object.entries(prev.aliases.aliases)) {
      if (!(k in d.aliases.aliases)) aliasProblems.push(`alias removed: ${k}`);
      else if (d.aliases.aliases[k] !== v) aliasProblems.push(`alias changed: ${k}`);
    }
  }
  add("id_aliases", aliasProblems, `${Object.keys(d.aliases.aliases).length} alias(es), valid and append-only`);

  const know: string[] = [];
  const kp = d.knowledge.products as Record<string, unknown>;
  for (const id of productIds) if (!kp[id]) know.push(`no knowledge for ${id}`);
  for (const id of Object.keys(kp)) if (!productIds.has(id)) know.push(`orphan knowledge ${id}`);
  if (!know.length) {
    const fresh = serializeKnowledge(buildKnowledge(d.catalog, d.historical, d.sources, d.historicalSources));
    if (fresh !== serializeKnowledge(d.knowledge)) know.push("product-knowledge.json is stale (differs from buildKnowledge of this dataset)");
  }
  add("knowledge", know, `${Object.keys(kp).length}/${productIds.size} products covered; file equals a fresh build`);

  const win: string[] = [];
  const catById = new Map(a.catalogs.map((c) => [c.id, c]));
  const firstPl = firstPlacements(a.placements);
  for (const o of a.offers) if (!offerWindow(o, catById.get(o.catalogId), firstPl.get(o.id))) win.push(`offer ${o.id}: no usable validity window`);
  add("validity_windows", win, `${a.offers.length} offers resolve to a printed window`);

  // A-04/A-02: every product new to this dataset (an id the previous version did not have, or a live product of a
  // catalog the previous version did not have) must carry an image state. Legacy rows (historical.json, pre-S7)
  // have none and stay as they are; with no previous version (bootstrap snapshot, a rollback target re-validated
  // on its own) there is nothing "new" to check.
  if (prev) {
    const prevIds = new Set([...prev.catalog.products, ...prev.historical.products].map((p) => p.id));
    const prevCats = new Set([...prev.catalog.catalogs, ...prev.historical.catalogs].map((c) => c.id));
    const newCatProducts = new Set(d.catalog.offers.filter((o) => !prevCats.has(o.catalogId)).map((o) => o.productId));
    const noQuality = d.catalog.products.filter((p) => (!prevIds.has(p.id) || newCatProducts.has(p.id)) && !p.image.quality).map((p) => `${p.id}: no image.quality`);
    add("image_quality", noQuality, "every new product carries an image state (verified_clean / acceptable_source / needs_review / missing)");
  }

  // S8: complete image metadata on EVERY live product (not only new ones): src + positive width/height (schema) and
  // an explicit image state. A row without a state is a pre-S7 legacy row the app would show as acceptable_source;
  // such a dataset is refused (publish, validate and rollback alike), so a rollback can never bring back images that
  // were reviewed and replaced by a placeholder.
  const incomplete = d.catalog.products
    .filter((p) => !imageMetadataComplete(p))
    .map((p) => `${p.id}: ${p.image?.quality ? `image incomplete` : "no image.quality"}`);
  add("image_metadata", incomplete, `all ${d.catalog.products.length} live products carry src, width, height and an image state`);

  // S8: the reviewed decision log binds every dataset (see imageDecisions.ts); it is read, never written, here.
  const log = loadImageDecisions(root);
  const broken = [...log.errors];
  const byId = new Map(d.catalog.products.map((p) => [p.id, p]));
  for (const dec of log.decisions.values()) {
    const p = byId.get(dec.productId);
    const v = p ? decisionViolation(p, dec) : null;
    if (v) broken.push(`${dec.productId}: ${v}`);
  }
  add("image_decisions", broken, log.file ? `${log.decisions.size} reviewed image decision(s) honoured` : "no image decision log");

  // Live offers need an audit-trail entry. The pre-S6 historical catalogs (41/26, 14/26) never had one: reported, not blocking.
  const src: string[] = [];
  for (const o of d.catalog.offers) if (!d.sources.offers[o.id]) src.push(`offer ${o.id} has no source entry`);
  const histMissing = d.historical.offers.filter((o) => !d.historicalSources.offers[o.id]).length;
  add("sources", src, `every live offer has an audit-trail entry; ${histMissing} historical offer(s) predate the historical sources file`);

  if (prev) {
    const lost = lostIds(prev, d);
    add("compatibility", lost, `every product, offer and alias id of the previous version still resolves`);
  } else checks.push({ name: "compatibility", pass: true, detail: "no previous version (bootstrap)" });

  checks.push(...assetChecks(root, d, prev, assetRoots));

  const live = new Set(d.catalog.catalogs.map((c) => c.id));
  const retained = CATALOG_RETENTION.retainedCatalogIds.filter((id) => live.has(id));
  checks.push({
    name: "retention",
    pass: true,
    detail: `retention ${CATALOG_RETENTION.enabled ? "on" : "off"}; ${retained.length}/${CATALOG_RETENTION.retainedCatalogIds.length} retained ids are live${retained.length < CATALOG_RETENTION.retainedCatalogIds.length ? " (others are inert for this dataset)" : ""}`,
  });
  return checks;
}

/** Checks about the pictures (state, decisions, asset files); everything else is factual (ids, prices, dates, sources). */
export const VISUAL_CHECKS: ReadonlySet<string> = new Set(["image_metadata", "image_quality", "image_decisions", "assets"]);

export type ValidationSplit = { passed: boolean; failed: string[] };
/** Factual and visual validation reported separately (a dataset needs both to pass). */
export function splitChecks(checks: Check[]): { factual: ValidationSplit; visual: ValidationSplit } {
  const part = (visual: boolean): ValidationSplit => {
    const mine = checks.filter((c) => VISUAL_CHECKS.has(c.name) === visual);
    return { passed: mine.every((c) => c.pass), failed: mine.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`) };
  };
  return { factual: part(false), visual: part(true) };
}

// ------------------------------------------------------------------ manifest + versions

export type ManifestExtras = {
  extractRuns?: DatasetManifest["builtFrom"]["extractRuns"];
  overridesSha256?: string | null;
  sourcePdfSha256?: Record<string, string>;
  /** Inherit run provenance / pdf hashes from the base manifest. */
  base?: DatasetManifest | null;
};

/**
 * S9 A4-04: catalog id -> sha256 of the canonical (published) source PDF, from `<root>/datasets/source-pdfs.json`.
 * Empty when the record is absent or unreadable (fresh test roots). Used as the last fallback for sourcePdfSha256.
 */
export function recordedSourcePdfs(root: string): Map<string, string> {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(datasetsDir(root), "source-pdfs.json"), "utf8")) as { catalogs?: Record<string, { sha256?: unknown }> };
    return new Map(
      Object.entries(rec.catalogs ?? {}).flatMap(([id, e]) => (typeof e?.sha256 === "string" && /^[0-9a-f]{64}$/.test(e.sha256) ? [[id, e.sha256] as const] : [])),
    );
  } catch {
    return new Map();
  }
}

export function buildManifest(root: string, texts: Texts, d: Loaded, checks: Check[], version: string, extras: ManifestExtras = {}): DatasetManifest {
  const a = all(d);
  const firstPl = firstPlacements(a.placements);
  const liveIds = new Set(d.catalog.catalogs.map((c) => c.id));
  const basePdf = new Map((extras.base?.catalogs ?? []).map((c) => [c.id, c.sourcePdfSha256]));
  const recordedPdf = recordedSourcePdfs(root);
  const catalogs = a.catalogs.map((c) => {
    const windows = a.offers.filter((o) => o.catalogId === c.id).map((o) => offerWindow(o, c, firstPl.get(o.id)));
    return {
      id: c.id,
      validFrom: c.validFrom,
      validTo: c.validTo,
      role: liveIds.has(c.id) ? ("live" as const) : ("historical" as const),
      sourcePdfSha256: extras.sourcePdfSha256?.[c.id] ?? basePdf.get(c.id) ?? recordedPdf.get(c.id) ?? null,
      latestValidTo: latestValidTo([...windows, { from: c.validFrom, to: c.validTo }]) ?? c.validTo,
    };
  });
  const kp = d.knowledge.products as Record<string, unknown>;
  const covered = d.catalog.products.filter((p) => kp[p.id]).length;
  const runs = [...(extras.base?.builtFrom.extractRuns ?? []), ...(extras.extractRuns ?? [])];
  const seen = new Set<string>();
  return manifestSchema.parse({
    schema: "sparko.dataset.manifest/1",
    datasetVersion: version,
    createdAt: new Date().toISOString(),
    files: fileHashes(texts),
    catalogs,
    retention: { enabled: CATALOG_RETENTION.enabled, retainedCatalogIds: CATALOG_RETENTION.retainedCatalogIds.filter((id) => liveIds.has(id)) },
    counts: {
      products: a.products.length,
      offers: a.offers.length,
      placements: a.placements.length,
      knowledgeCoverage: d.catalog.products.length ? covered / d.catalog.products.length : 1,
    },
    idAliases: d.aliases.aliases,
    builtFrom: {
      gitSha: gitSha(root),
      extractRuns: runs.filter((r) => {
        const k = `${r.pdfSha256}:${r.recordsSha256}`;
        return !seen.has(k) && !!seen.add(k);
      }),
      overridesSha256: extras.overridesSha256 ?? null,
    },
    audit: { log: `audit/${version}/log.jsonl` },
    validation: { passed: checks.every((c) => c.pass), checks },
  });
}

/** Writes an immutable version directory (files + manifest.json). Refuses to change an existing one. */
export function writeVersion(dir: string, texts: Texts, manifest: DatasetManifest): void {
  if (fs.existsSync(path.join(dir, "manifest.json"))) {
    for (const f of DATA_FILES)
      if (fs.readFileSync(path.join(dir, f), "utf8") !== texts[f]) throw new Error(`version ${path.basename(dir)} already exists with different ${f}; versions are immutable`);
    return; // same bytes: idempotent
  }
  for (const f of DATA_FILES) writeAtomic(path.join(dir, f), texts[f]);
  writeJson(path.join(dir, "manifest.json"), manifest); // written last: a version without a manifest is incomplete
}

/** Verifies that a version's files still match its manifest hashes. */
export function verifyVersion(root: string, version: string): string[] {
  const m = readManifest(root, version);
  const texts = readVersionTexts(root, version);
  const now = fileHashes(texts);
  return DATA_FILES.filter((f) => m.files[f]?.sha256 !== now[f].sha256).map((f) => `${version}/${f} does not match its manifest hash`);
}

// ------------------------------------------------------------------ pointer + src/data copy

export function readPointer(root: string): DatasetPointer | null {
  const file = pointerPath(root);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`datasets/current.json is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = pointerSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`datasets/current.json is malformed: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  // R6-05: the pointer must name a version that exists in datasets/ (not only a well-formed id)
  if (!listVersions(root).includes(parsed.data.current)) throw new Error(`datasets/current.json names ${parsed.data.current}, which is not a dataset version in datasets/`);
  return parsed.data;
}

/** L-R6-2: the pointer, or why it is unusable, without throwing (for status/health reports). */
export function pointerState(root: string): { pointer: DatasetPointer | null; error: string | null } {
  try {
    return { pointer: readPointer(root), error: null };
  } catch (e) {
    return { pointer: null, error: (e as Error).message };
  }
}

export function writePointer(root: string, p: DatasetPointer): void {
  writeJson(pointerPath(root), pointerSchema.parse(p));
}

/** Files of src/data whose bytes differ from the given (default: current) version. */
export function drift(root: string, version?: string): string[] {
  const v = version ?? readPointer(root)?.current;
  if (!v) return [];
  const m = readManifest(root, v);
  return DATA_FILES.filter((f) => {
    const file = path.join(srcDataDir(root), f);
    return !fs.existsSync(file) || sha256(fs.readFileSync(file)) !== m.files[f]?.sha256;
  });
}

// ------------------------------------------------------------------ init (bootstrap)

/** Snapshots src/data as a dataset version and points current at it (only when no pointer exists yet). */
export function init(root: string, by = "ingest-cli"): { version: string; created: boolean; manifest: DatasetManifest } {
  return withLock(root, "ingest init", () => {
    const existing = readPointer(root);
    const texts = readSrcTexts(root);
    const d = parseTexts(texts);
    const same = findVersionWithSameFiles(root, texts);
    if (existing) {
      if (same === existing.current) return { version: same, created: false, manifest: readManifest(root, same) };
      throw new Error(`datasets/current.json already points at ${existing.current}; src/data has drifted (${drift(root).join(", ")}). Use publish/rollback.`);
    }
    // round-trip guard: the serializer must reproduce the bytes, or later versions would rewrite untouched rows
    const again = serializeDataset(d, texts);
    const mismatch = DATA_FILES.filter((f) => again[f] !== texts[f]);
    if (mismatch.length) throw new Error(`serializer does not round-trip ${mismatch.join(", ")}; refusing to snapshot`);
    const version = same ?? computeVersion(texts);
    const checks = validateDataset(root, d, null);
    const manifest = same ? readManifest(root, same) : buildManifest(root, texts, d, checks, version);
    if (!same) writeVersion(versionDir(root, version), texts, manifest);
    writePointer(root, { current: version, previous: null, publishedAt: new Date().toISOString(), publishedBy: by });
    return { version, created: !same, manifest };
  });
}

// ------------------------------------------------------------------ diff

export type DatasetDiff = {
  from: string;
  to: string;
  catalogs: { added: string[]; removed: string[]; retired: string[]; revived: string[] };
  products: { added: number; removed: number; changed: number; moved: number };
  offers: { added: number; removed: number; changed: number; priceChanged: number };
  lostIds: string[];
  aliases: { added: string[]; removed: string[] };
  files: { changed: string[] };
};

export function diffLoaded(from: string, a: Loaded, to: string, b: Loaded, fa?: DatasetManifest["files"], fb?: DatasetManifest["files"]): DatasetDiff {
  const A = all(a);
  const B = all(b);
  const liveA = new Set(a.catalog.catalogs.map((c) => c.id));
  const liveB = new Set(b.catalog.catalogs.map((c) => c.id));
  const catsA = new Set(A.catalogs.map((c) => c.id));
  const catsB = new Set(B.catalogs.map((c) => c.id));
  const cmp = <T extends { id: string }>(x: T[], y: T[]) => {
    const mx = new Map(x.map((r) => [r.id, r]));
    const my = new Map(y.map((r) => [r.id, r]));
    let added = 0;
    let removed = 0;
    let changed = 0;
    for (const [id, r] of my) {
      const o = mx.get(id);
      if (!o) added++;
      else if (JSON.stringify(o) !== JSON.stringify(r)) changed++;
    }
    for (const id of mx.keys()) if (!my.has(id)) removed++;
    return { added, removed, changed, mx, my };
  };
  const p = cmp(A.products, B.products);
  const o = cmp(A.offers, B.offers);
  const liveProdA = new Set(a.catalog.products.map((x) => x.id));
  const liveProdB = new Set(b.catalog.products.map((x) => x.id));
  let moved = 0;
  for (const id of p.my.keys()) if (p.mx.has(id) && liveProdA.has(id) !== liveProdB.has(id)) moved++;
  let priceChanged = 0;
  for (const [id, r] of o.my) {
    const x = o.mx.get(id);
    if (x && x.priceCents !== r.priceCents) priceChanged++;
  }
  const aa = a.aliases.aliases;
  const ab = b.aliases.aliases;
  return {
    from,
    to,
    catalogs: {
      added: [...catsB].filter((c) => !catsA.has(c)),
      removed: [...catsA].filter((c) => !catsB.has(c)),
      retired: [...liveA].filter((c) => !liveB.has(c) && catsB.has(c)),
      revived: [...liveB].filter((c) => !liveA.has(c) && catsA.has(c)),
    },
    products: { added: p.added, removed: p.removed, changed: p.changed, moved },
    offers: { added: o.added, removed: o.removed, changed: o.changed, priceChanged },
    lostIds: lostIds(a, b),
    aliases: { added: Object.keys(ab).filter((k) => !(k in aa)), removed: Object.keys(aa).filter((k) => !(k in ab)) },
    files: { changed: fa && fb ? DATA_FILES.filter((f) => fa[f]?.sha256 !== fb[f]?.sha256) : [] },
  };
}

export function diffVersions(root: string, va: string, vb: string): DatasetDiff {
  return diffLoaded(
    va,
    parseTexts(readVersionTexts(root, va)),
    vb,
    parseTexts(readVersionTexts(root, vb)),
    readManifest(root, va).files,
    readManifest(root, vb).files,
  );
}
