/**
 * Extraction benchmark scorer (Lead 5, S7). Scores Lead 2's `sparko.extract.record/1` output (CONTRACTS §3) against
 * a gold set the extractor never saw. Offline, no network, no paid API, 0 USD.
 *
 *   npx tsx evals/v2/extraction.ts --pred <run dir | records.jsonl> [--pred …] --gold <gold> [--gold-kinds priced]
 *                                  [--catalogs a,b] [--out <file outside repo>]
 *
 *   --gold dataset            dev gold: the published src/data/catalog.json (763 hand-verified offers; NOT independent,
 *                             the extractor was tuned on these catalogs — label "dev")
 *   --gold <dir>              record-shaped gold: <dir>/<catalogId>/{records.jsonl,pages.json,catalog.json} (see
 *                             goldFromDir); `--gold-kinds priced` scores only priced_offer, from_price, multibuy gold
 *   --gold <path>.jsonl       isolated gold in `sparko.extract.gold/1` (schema below; e.g. the held-out annotations in
 *                             C:/Users/Maj/.sparko-holdout/extract-gold/, run once by the coordinator)
 *   --gold <path>.json        any catalog.json-shaped file (catalogs/products/offers/placements)
 *
 * Gold `sparko.extract.gold/1`, one JSON object per line:
 *   { "schema":"sparko.extract.gold/1", "type":"page", "catalogId":"…", "pdfPageIndex":3 }            annotated page (scope)
 *   { "schema":"sparko.extract.gold/1", "type":"offer", "id":"g-…", "catalogId":"…", "pdfPageIndex":3,
 *     "bbox":[x0,y0,x1,y1] (fractions of the page, origin top-left; optional),
 *     "fields": { "name":"…", "brand":null, "packQuantity":500, "packUnit":"g", "priceCents":249,
 *                 "regularPriceCents":329, "discountPercent":24, "loyaltyRequired":"spar_plus",
 *                 "validFrom":"2026-12-02", "validTo":"2026-12-08" } }
 * A field the page does not print is null or absent and is then not scored. Only annotated pages are in scope; a
 * gold file without "page" lines scopes to the pages that carry gold offers.
 *
 * Matching is by page and layout (bbox overlap), with name similarity as a tie-break and fallback; prices are never
 * used to match, so a wrong price shows up as a wrong price, not as a miss. Prediction `source.pageSize` may be `[w, h]`
 * or `{width, height}`; a record with a box but no usable page size is a counted, printed warning. Output: coverage
 * (any state / not rejected / verified), per-critical-field accuracy among verified matched records split into
 * stated-wrong and not-stated, prices stated-wrong / printed-but-omitted / combined, unsupported prices, a per-catalog
 * breakdown, state distribution (by state, reason, kind). Gold content is never printed: stdout carries aggregates
 * only; per-item detail goes to --out (outside the repo).
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DATASET_PATH, fold, loadDataset, REPO_ROOT } from "./dataset";
import { writeOutsideRepo } from "./io";
import { ratio } from "./scorer";
import type { Ratio } from "./types";

export const EXTRACTION_SCORER_VERSION = "1.1.0";
export const GOLD_SCHEMA = "sparko.extract.gold/1";

export const CRITICAL_FIELDS = ["name", "brand", "pack", "priceCents", "regularPriceCents", "discountPercent", "loyaltyRequired", "validFrom", "validTo"] as const;
export type CriticalField = (typeof CRITICAL_FIELDS)[number];

export type GoldFields = {
  name?: string | null;
  brand?: string | null;
  packQuantity?: number | null;
  packUnit?: string | null;
  priceCents?: number | null;
  regularPriceCents?: number | null;
  discountPercent?: number | null;
  loyaltyRequired?: string | null;
  validFrom?: string | null;
  validTo?: string | null;
};
export type GoldOffer = {
  id: string;
  catalogId: string;
  pdfPageIndex: number;
  /** Page fractions, origin top-left. For record-shaped gold this is filled at scoring time from bboxPt. */
  bbox: [number, number, number, number] | null;
  fields: GoldFields & { packCount?: number | null };
  /** Record-shaped gold only: the record kind and its box in PDF points (top-left origin) with its own page size. */
  kind?: string;
  bboxPt?: [number, number, number, number] | null;
  pageSize?: [number, number] | null;
};
export type Gold = { offers: GoldOffer[]; pages: Set<string>; sha256: string; source: "dataset" | "gold-jsonl" | "catalog-json" | "gold-dir" };

/** `--gold-kinds priced`: the kinds that carry a price a shopper acts on. */
export const PRICED_KINDS = ["priced_offer", "from_price", "multibuy"] as const;

type Field = { value: unknown; evidence?: { text?: string; method?: string; bbox?: number[] }[] };
/** L2 writes `{width, height}` (538b4db); older runs wrote `[w, h]`. Both are accepted. */
export type PageSize = number[] | { width?: number; height?: number } | null;
export type PredRecord = {
  schema?: string;
  source: { catalogId: string; pdfPageIndex: number; groupId: string; groupBbox?: number[] | null; pageSize?: PageSize; pipelineVersion?: string };
  kind: string;
  state: string;
  stateReason?: string | null;
  fields: Record<string, Field | undefined>;
};

const pageKey = (catalogId: string, pdfPageIndex: number) => `${catalogId}#${pdfPageIndex}`;
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------- gold loading

function loyaltyOf(o: { conditions: { spPlusRequired: boolean; couponRequired: boolean } }): string {
  return o.conditions.couponRequired ? "coupon" : o.conditions.spPlusRequired ? "spar_plus" : "none";
}

/** Converts a catalog.json-shaped dataset into gold offers (one per placement), scoped to every page of its catalogs. */
export function goldFromDataset(path: string = DATASET_PATH): Gold {
  const raw = readFileSync(path);
  const ds = loadDataset(path);
  const json = JSON.parse(raw.toString("utf8")) as {
    catalogs: { id: string; pageCount: number }[];
    products: { id: string; name: string; brand: string | null; descriptor?: string | null; quantity?: { amount: number; unit: string | null } | null }[];
    offers: { id: string; productId: string; catalogId: string; priceCents: number; regularPriceCents: number | null; discountPercent: number | null; conditions: { spPlusRequired: boolean; couponRequired: boolean } }[];
    placements: { offerId: string; catalogId: string; pdfPageIndex: number; bbox?: { x: number; y: number; width: number; height: number } | null }[];
  };
  const prod = new Map(json.products.map((p) => [p.id, p]));
  const off = new Map(json.offers.map((o) => [o.id, o]));
  const pages = new Set<string>();
  for (const c of json.catalogs) for (let i = 0; i < (c.pageCount ?? 0); i++) pages.add(pageKey(c.id, i));
  const offers: GoldOffer[] = [];
  for (const pl of json.placements) {
    const o = off.get(pl.offerId);
    if (!o) continue;
    const p = prod.get(o.productId);
    const w = ds.window(o.id);
    const b = pl.bbox;
    offers.push({
      id: `${o.id}@${pl.pdfPageIndex}`,
      catalogId: pl.catalogId,
      pdfPageIndex: pl.pdfPageIndex,
      bbox: b ? [b.x, b.y, b.x + b.width, b.y + b.height] : null,
      fields: {
        name: p ? [p.name, p.descriptor].filter(Boolean).join(" ") : null,
        brand: p?.brand ?? null,
        packQuantity: p?.quantity?.unit ? p.quantity.amount : null,
        packUnit: p?.quantity?.unit ?? null,
        priceCents: o.priceCents,
        regularPriceCents: o.regularPriceCents,
        discountPercent: o.discountPercent,
        loyaltyRequired: loyaltyOf(o),
        validFrom: w?.from ?? null,
        validTo: w?.to ?? null,
      },
    });
  }
  return { offers, pages, sha256: sha256(raw), source: "dataset" };
}

export class GoldFormatError extends Error {}

/** Parses `sparko.extract.gold/1` JSONL. Errors name the line number only, never its content. */
export function goldFromJsonl(raw: string): Gold {
  const offers: GoldOffer[] = [];
  const pages = new Set<string>();
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      throw new GoldFormatError(`gold line ${i + 1}: not JSON`);
    }
    if (o.schema !== GOLD_SCHEMA) throw new GoldFormatError(`gold line ${i + 1}: schema is not ${GOLD_SCHEMA}`);
    if (typeof o.catalogId !== "string" || !Number.isInteger(o.pdfPageIndex)) throw new GoldFormatError(`gold line ${i + 1}: catalogId/pdfPageIndex missing`);
    const pk = pageKey(o.catalogId, o.pdfPageIndex as number);
    if (o.type === "page") {
      pages.add(pk);
      return;
    }
    if (o.type !== "offer") throw new GoldFormatError(`gold line ${i + 1}: type must be "page" or "offer"`);
    const bb = o.bbox;
    const bbox = Array.isArray(bb) && bb.length === 4 && bb.every((v) => typeof v === "number") ? (bb as [number, number, number, number]) : null;
    if (bbox && bbox.some((v) => v < 0 || v > 1)) throw new GoldFormatError(`gold line ${i + 1}: bbox must be page fractions 0..1`);
    offers.push({ id: String(o.id ?? `line-${i + 1}`), catalogId: o.catalogId, pdfPageIndex: o.pdfPageIndex as number, bbox, fields: (o.fields ?? {}) as GoldFields });
  });
  if (!pages.size) for (const g of offers) pages.add(pageKey(g.catalogId, g.pdfPageIndex));
  return { offers, pages, sha256: sha256(raw), source: "gold-jsonl" };
}

/** `[w, h]` or `{width, height}` → `[w, h]` with both > 0, else null. */
export function pageSizeOf(s: unknown): [number, number] | null {
  let w: unknown;
  let h: unknown;
  if (Array.isArray(s)) [w, h] = s.length === 2 ? s : [];
  else if (s && typeof s === "object") ({ width: w, height: h } = s as { width?: unknown; height?: unknown });
  return typeof w === "number" && typeof h === "number" && w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h) ? [w, h] : null;
}

const box4 = (b: unknown): [number, number, number, number] | null =>
  Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && Number.isFinite(v)) ? (b as [number, number, number, number]) : null;

/** pages.json: `[3, 4]`, `[{"pdfPageIndex":3}, …]` or `{"pages": …}` of either; an entry with `annotated: false` is skipped. */
function pagesFromJson(raw: unknown, where: string): number[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { pages?: unknown }).pages) ? (raw as { pages: unknown[] }).pages : null;
  if (!list) throw new GoldFormatError(`${where}: expected an array of page indices or {"pages": [...]}`);
  const out: number[] = [];
  list.forEach((p, i) => {
    if (Number.isInteger(p)) out.push(p as number);
    else if (p && typeof p === "object") {
      const o = p as { pdfPageIndex?: unknown; pageIndex?: unknown; annotated?: unknown };
      if (o.annotated === false) return;
      const idx = Number.isInteger(o.pdfPageIndex) ? o.pdfPageIndex : o.pageIndex;
      if (!Number.isInteger(idx)) throw new GoldFormatError(`${where}: entry ${i + 1} has no pdfPageIndex`);
      out.push(idx as number);
    } else throw new GoldFormatError(`${where}: entry ${i + 1} is not a page index`);
  });
  return out;
}

/**
 * Record-shaped gold (CONTRACTS §3 record shape, as annotated by the coordinator):
 *   <dir>/<catalogId>/records.jsonl   one record per line: fields.<f>.value, source.{catalogId,pdfPageIndex,groupBbox
 *                                     (PDF points, origin top-left), pageSize?}, kind, state
 *   <dir>/<catalogId>/pages.json      annotated pages (scope); absent → the pages that carry records
 *   <dir>/<catalogId>/catalog.json    catalog metadata (only its id is used, as a fallback catalogId)
 * A `<dir>` that itself holds records.jsonl is read as a single catalog. Gold offers are the records whose kind is
 * not `non_offer`. A field the record does not state is not scored. Errors name the file and line, never content.
 */
export function goldFromDir(dir: string): Gold {
  const catDirs = existsSync(join(dir, "records.jsonl"))
    ? [dir]
    : readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "records.jsonl")))
        .map((e) => join(dir, e.name))
        .sort();
  if (!catDirs.length) throw new GoldFormatError("gold dir: no <catalogId>/records.jsonl found");
  const offers: GoldOffer[] = [];
  const pages = new Set<string>();
  const hash = createHash("sha256");
  for (const cd of catDirs) {
    const name = basename(cd);
    let catalogId = name;
    let catalogIdFromFile: string | null = null;
    const catPath = join(cd, "catalog.json");
    if (existsSync(catPath)) {
      const raw = readFileSync(catPath);
      hash.update(`catalog.json\u0000${name}\u0000`).update(raw);
      try {
        const c = JSON.parse(raw.toString("utf8")) as { id?: unknown; catalogId?: unknown };
        const id = typeof c.catalogId === "string" ? c.catalogId : typeof c.id === "string" ? c.id : null;
        if (id) catalogId = catalogIdFromFile = id;
      } catch {
        throw new GoldFormatError(`gold ${name}/catalog.json: not JSON`);
      }
    }
    const recRaw = readFileSync(join(cd, "records.jsonl"), "utf8");
    hash.update(`records.jsonl\u0000${name}\u0000`).update(recRaw);
    const recPages = new Set<string>();
    recRaw.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const where = `gold ${name}/records.jsonl line ${i + 1}`;
      let o: { kind?: unknown; state?: unknown; source?: Record<string, unknown>; fields?: Record<string, { value?: unknown } | undefined>; id?: unknown };
      try {
        o = JSON.parse(line);
      } catch {
        throw new GoldFormatError(`${where}: not JSON`);
      }
      const src = o.source ?? {};
      const cid = typeof src.catalogId === "string" ? src.catalogId : catalogId;
      if (!Number.isInteger(src.pdfPageIndex)) throw new GoldFormatError(`${where}: source.pdfPageIndex missing`);
      if (typeof o.kind !== "string") throw new GoldFormatError(`${where}: kind missing`);
      const page = src.pdfPageIndex as number;
      recPages.add(pageKey(cid, page));
      if (o.kind === "non_offer") return;
      const v = (f: string) => o.fields?.[f]?.value ?? null;
      const str = (x: unknown) => (typeof x === "string" && x.trim() ? x : null);
      const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
      const nm = [str(v("name")), str(v("variant"))].filter(Boolean).join(" ");
      offers.push({
        id: String(o.id ?? src.groupId ?? `${name}:${i + 1}`),
        catalogId: cid,
        pdfPageIndex: page,
        bbox: null,
        bboxPt: box4(src.groupBbox),
        pageSize: pageSizeOf(src.pageSize),
        kind: o.kind,
        fields: {
          name: nm || null,
          brand: str(v("brand")),
          packQuantity: num(v("packQuantity")),
          packUnit: str(v("packUnit")),
          packCount: num(v("packCount")),
          priceCents: num(v("priceCents")),
          regularPriceCents: num(v("regularPriceCents")),
          discountPercent: num(v("discountPercent")),
          loyaltyRequired: str(v("loyaltyRequired")),
          validFrom: str(v("validFrom")),
          validTo: str(v("validTo")),
        },
      });
    });
    const pagesPath = join(cd, "pages.json");
    if (existsSync(pagesPath)) {
      const raw = readFileSync(pagesPath);
      hash.update(`pages.json\u0000${name}\u0000`).update(raw);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new GoldFormatError(`gold ${name}/pages.json: not JSON`);
      }
      // pages.json is keyed by the catalog's id: catalog.json, else the records' own catalogId when unanimous, else the dir name.
      const recCats = new Set([...recPages].map((k) => k.slice(0, k.lastIndexOf("#"))));
      const pid = catalogIdFromFile ?? (recCats.size === 1 ? [...recCats][0] : catalogId);
      for (const p of pagesFromJson(parsed, `gold ${name}/pages.json`)) pages.add(pageKey(pid, p));
    } else for (const k of recPages) pages.add(k);
  }
  return { offers, pages, sha256: hash.digest("hex"), source: "gold-dir" };
}

export function loadGold(arg: string): Gold {
  if (arg === "dataset") return goldFromDataset();
  if (existsSync(arg) && statSync(arg).isDirectory()) return goldFromDir(arg);
  const raw = readFileSync(arg, "utf8");
  if (raw.trimStart().startsWith("{\"schema\"") || /\.jsonl$/i.test(arg)) return goldFromJsonl(raw);
  return { ...goldFromDataset(arg), source: "catalog-json" };
}

// ---------------------------------------------------------------- predictions

export function loadPred(paths: string[]): { records: PredRecord[]; sha256: string; pipelineVersions: string[] } {
  const raws: string[] = [];
  for (const p of paths) {
    const file = existsSync(p) && statSync(p).isDirectory() ? join(p, "records.jsonl") : p;
    raws.push(readFileSync(file, "utf8"));
  }
  const records = raws.flatMap((r) => r.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as PredRecord));
  const pv = [...new Set(records.map((r) => r.source.pipelineVersion ?? "unknown"))].sort();
  return { records, sha256: sha256(raws.join("\n\u0000\n")), pipelineVersions: pv };
}

// ---------------------------------------------------------------- matching

const tokens = (s: string | null | undefined) => new Set(fold(s ?? "").split(/[^a-z0-9]+/).filter((t) => t.length > 1));

/** Dice coefficient over folded tokens (diacritics- and case-insensitive). */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const t of A) if (B.has(t) || [...B].some((u) => t.length >= 4 && u.length >= 4 && (t.startsWith(u.slice(0, 4)) && u.startsWith(t.slice(0, 4))))) n++;
  return (2 * n) / (A.size + B.size);
}

const toFrac = (b: [number, number, number, number], s: [number, number]): [number, number, number, number] => [b[0] / s[0], b[1] / s[1], b[2] / s[0], b[3] / s[1]];

function predBboxFrac(r: PredRecord): [number, number, number, number] | null {
  const b = box4(r.source.groupBbox);
  const s = pageSizeOf(r.source.pageSize);
  return b && s ? toFrac(b, s) : null;
}

/** A record with a box but no usable page size cannot be placed on the page: it matches by name only. */
const bboxWithoutPageSize = (r: PredRecord) => box4(r.source.groupBbox) != null && pageSizeOf(r.source.pageSize) == null;

/**
 * Converts record-shaped gold boxes (PDF points) to page fractions: the gold record's own page size, else the page
 * size the prediction records report for the same page. Returns the gold with boxes resolved and the number of gold
 * boxes that could not be converted (those match by name only).
 */
export function resolveGoldBoxes(gold: GoldOffer[], preds: PredRecord[]): { offers: GoldOffer[]; unresolved: number } {
  const predSize = new Map<string, [number, number]>();
  for (const r of preds) {
    const s = pageSizeOf(r.source.pageSize);
    const k = pageKey(r.source.catalogId, r.source.pdfPageIndex);
    if (s && !predSize.has(k)) predSize.set(k, s);
  }
  let unresolved = 0;
  const offers = gold.map((g) => {
    if (g.bbox || !g.bboxPt) return g;
    const s = g.pageSize ?? predSize.get(pageKey(g.catalogId, g.pdfPageIndex)) ?? null;
    if (!s) {
      unresolved++;
      return g;
    }
    return { ...g, bbox: toFrac(g.bboxPt, s) };
  });
  return { offers, unresolved };
}

/** Intersection over the smaller box: a product box inside a larger offer group still counts as one place. */
export function overlap(a: [number, number, number, number] | null, b: [number, number, number, number] | null): number | null {
  if (!a || !b) return null;
  const iw = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const ih = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const area = (x: number[]) => Math.max(1e-9, (x[2] - x[0]) * (x[3] - x[1]));
  return (iw * ih) / Math.min(area(a), area(b));
}

const predName = (r: PredRecord) => [r.fields.brand?.value, r.fields.name?.value, r.fields.variant?.value].filter((v) => typeof v === "string").join(" ");
const goldName = (g: GoldOffer) => [g.fields.brand, g.fields.name].filter(Boolean).join(" ");

export type Match = { gold: GoldOffer; pred: PredRecord; overlap: number | null; nameSim: number };

/**
 * Greedy one-to-one assignment per page. A pair is eligible when layout overlap ≥ 0.5, or overlap > 0 with name
 * similarity ≥ 0.34, or (no box on either side) name similarity ≥ 0.5. Score = overlap + name similarity.
 * Rejected / non_offer records take part (a gold offer extracted as non_offer is a matched-but-rejected record).
 */
export function matchRecords(gold: GoldOffer[], preds: PredRecord[]): { matches: Match[]; unmatchedGold: GoldOffer[]; unmatchedPred: PredRecord[] } {
  const byPage = new Map<string, { g: GoldOffer[]; p: PredRecord[] }>();
  for (const g of gold) {
    const k = pageKey(g.catalogId, g.pdfPageIndex);
    byPage.set(k, { g: [...(byPage.get(k)?.g ?? []), g], p: byPage.get(k)?.p ?? [] });
  }
  for (const r of preds) {
    const k = pageKey(r.source.catalogId, r.source.pdfPageIndex);
    byPage.set(k, { g: byPage.get(k)?.g ?? [], p: [...(byPage.get(k)?.p ?? []), r] });
  }
  const matches: Match[] = [];
  const unmatchedGold: GoldOffer[] = [];
  const unmatchedPred: PredRecord[] = [];
  for (const { g, p } of byPage.values()) {
    const pairs: (Match & { score: number })[] = [];
    for (const gi of g) {
      for (const pi of p) {
        const ov = overlap(gi.bbox, predBboxFrac(pi));
        const ns = nameSimilarity(goldName(gi), predName(pi));
        const ok = ov == null ? ns >= 0.5 : ov >= 0.5 || (ov > 0 && ns >= 0.34);
        if (ok) pairs.push({ gold: gi, pred: pi, overlap: ov, nameSim: ns, score: (ov ?? 0) + ns });
      }
    }
    // Prefer offer records over rejected ones for the same gold, then the best score.
    pairs.sort((a, b) => Number(b.pred.state !== "rejected") - Number(a.pred.state !== "rejected") || b.score - a.score);
    const gUsed = new Set<GoldOffer>();
    const pUsed = new Set<PredRecord>();
    for (const m of pairs) {
      if (gUsed.has(m.gold) || pUsed.has(m.pred)) continue;
      gUsed.add(m.gold);
      pUsed.add(m.pred);
      matches.push({ gold: m.gold, pred: m.pred, overlap: m.overlap, nameSim: m.nameSim });
    }
    unmatchedGold.push(...g.filter((x) => !gUsed.has(x)));
    unmatchedPred.push(...p.filter((x) => !pUsed.has(x)));
  }
  return { matches, unmatchedGold, unmatchedPred };
}

// ---------------------------------------------------------------- field comparison

const UNIT: Record<string, [string, number]> = { g: ["g", 1], kg: ["g", 1000], ml: ["ml", 1], l: ["ml", 1000], kos: ["kos", 1] };
function packNorm(q: unknown, u: unknown, count: unknown = 1): string | null {
  if (typeof q !== "number" || typeof u !== "string") return null;
  const n = typeof count === "number" && count > 0 ? count : 1;
  const m = UNIT[u.toLowerCase()] ?? [u.toLowerCase(), 1];
  return `${Math.round(q * n * m[1] * 1000) / 1000}${m[0]}`;
}

/** Gold "1 kos" is the dataset's default for an item sold singly with no printed pack, so it is not scored. */
const goldPack = (g: GoldFields) => (g.packQuantity === 1 && (g.packUnit ?? "").toLowerCase() === "kos" ? null : packNorm(g.packQuantity, g.packUnit));

const val = (r: PredRecord, f: string) => r.fields[f]?.value ?? null;

/** null = the gold does not print this field (not scored). */
export function compareField(f: CriticalField, g: GoldFields, r: PredRecord): boolean | null {
  switch (f) {
    case "name":
      return g.name ? nameSimilarity(g.name, [val(r, "name"), val(r, "variant")].filter((v) => typeof v === "string").join(" ")) >= 0.34 || nameSimilarity([g.brand, g.name].filter(Boolean).join(" "), predName(r)) >= 0.5 : null;
    case "brand": {
      if (!g.brand) return null;
      const pb = val(r, "brand");
      return typeof pb === "string" && (fold(pb).replace(/[^a-z0-9]/g, "") === fold(g.brand).replace(/[^a-z0-9]/g, "") || nameSimilarity(pb, g.brand) >= 0.66);
    }
    case "pack": {
      const gp = goldPack(g);
      if (gp == null) return null;
      // A multipack matches either its unit pack or its total (dataset stores the total, e.g. 6 × 0,5 l = 3 l).
      const gs = new Set([gp, packNorm(g.packQuantity, g.packUnit, (g as { packCount?: unknown }).packCount)]);
      return gs.has(packNorm(val(r, "packQuantity"), val(r, "packUnit"))) || gs.has(packNorm(val(r, "packQuantity"), val(r, "packUnit"), val(r, "packCount")));
    }
    case "priceCents":
      return g.priceCents == null ? null : val(r, "priceCents") === g.priceCents;
    case "regularPriceCents":
      return g.regularPriceCents == null ? null : val(r, "regularPriceCents") === g.regularPriceCents;
    case "discountPercent":
      return g.discountPercent == null ? null : val(r, "discountPercent") === g.discountPercent;
    case "loyaltyRequired":
      return g.loyaltyRequired == null ? null : (val(r, "loyaltyRequired") ?? "none") === g.loyaltyRequired;
    case "validFrom":
      return g.validFrom == null ? null : val(r, "validFrom") === g.validFrom;
    case "validTo":
      return g.validTo == null ? null : val(r, "validTo") === g.validTo;
  }
}

const PRED_FIELD: Record<CriticalField, string> = { name: "name", brand: "brand", pack: "packQuantity", priceCents: "priceCents", regularPriceCents: "regularPriceCents", discountPercent: "discountPercent", loyaltyRequired: "loyaltyRequired", validFrom: "validFrom", validTo: "validTo" };
/** Whether the record states the field at all (an omission is not a wrong value; loyalty absent means "none"). */
export const predHasField = (f: CriticalField, r: PredRecord) => f === "loyaltyRequired" || val(r, PRED_FIELD[f]) != null;

/** Euro renderings of a cent amount as printed in SPAR leaflets ("2,49", "2.49", "249"). */
function centsForms(c: number): string[] {
  const e = Math.floor(c / 100);
  const d = String(c % 100).padStart(2, "0");
  return [`${e},${d}`, `${e}.${d}`, `${e}${d}`, ...(d === "00" ? [`${e}`] : [])];
}

/** A price is supported when some evidence item of that field (non-derived) carries its digits. */
export function priceSupported(r: PredRecord, f: "priceCents" | "regularPriceCents" | "loyaltyPriceCents"): boolean | null {
  const v = val(r, f);
  if (typeof v !== "number") return null;
  const ev = (r.fields[f]?.evidence ?? []).filter((e) => e.method !== "derived");
  const forms = centsForms(v);
  return ev.some((e) => {
    const t = (e.text ?? "").replace(/\s+/g, "");
    return forms.some((x) => t.includes(x));
  });
}

// ---------------------------------------------------------------- report

/** Errors on one field among verified matches where the gold prints it: the record states a wrong value, or omits it. */
export type FieldErrors = { statedWrong: Ratio; notStated: Ratio; combined: Ratio };
/** Prices (priceCents, regularPriceCents) over all verified matches; a record can be in both parts, so combined ≤ sum. */
export type PriceErrors = { statedWrong: Ratio; omittedPrinted: Ratio; combined: Ratio };
export type CatalogBreakdown = { goldOffers: number; verified: Ratio; allCriticalCorrect: Ratio; fields: Record<CriticalField, Ratio> };

export type ExtractionReport = {
  scope: { goldOffers: number; annotatedPages: number; predRecordsInScope: number; predRecordsOutOfScope: number; goldKinds: string[] | "all"; goldExcludedByKind: number };
  coverage: { anyState: Ratio; notRejected: Ratio; verified: Ratio };
  autoVerifiedShareOfMatched: Ratio;
  fieldAccuracyAmongVerified: Record<CriticalField, Ratio>;
  /** Correct among verified matched records that state the field (wrong value rate = 1 − this; omissions excluded). */
  fieldPrecisionAmongVerified: Record<CriticalField, Ratio>;
  fieldErrorsAmongVerified: Record<CriticalField, FieldErrors>;
  allCriticalCorrectAmongVerified: Ratio;
  priceErrorsAmongVerified: PriceErrors;
  /** = priceErrorsAmongVerified.combined (kept for older readers of --out). */
  wrongPriceAmongVerified: Ratio;
  unsupportedPriceAmongVerified: Ratio;
  unmatchedVerifiedPriced: number;
  states: { all: Record<string, number>; matched: Record<string, number>; unmatched: Record<string, number> };
  stateReasons: Record<string, number>;
  kinds: Record<string, number>;
  missedGoldByCatalog: Record<string, number>;
  byCatalog: Record<string, CatalogBreakdown>;
  warnings: { predBboxWithoutPageSize: number; goldBboxWithoutPageSize: number };
};

/** Whether the record states the field for the stated-wrong / not-stated split (loyalty: an explicit value). */
const statesField = (f: CriticalField, r: PredRecord) => (f === "loyaltyRequired" ? val(r, "loyaltyRequired") != null : predHasField(f, r));

export function parseGoldKinds(arg: string | undefined): string[] | undefined {
  if (!arg) return undefined;
  const kinds = arg.split(",").flatMap((k) => (k.trim() === "priced" ? [...PRICED_KINDS] : k.trim() ? [k.trim()] : []));
  return kinds.length ? [...new Set(kinds)] : undefined;
}

const inc = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

/**
 * catalogs: restrict scope to these catalogs. Default: for the dataset gold (which covers every page of every
 * published catalog) the catalogs present in the predictions; for an annotated gold file, all annotated pages (a
 * catalog missing from the predictions then counts as missed).
 */
export function scoreExtraction(gold: Gold, preds: PredRecord[], opts: { catalogs?: string[]; goldKinds?: string[] } = {}): { report: ExtractionReport; detail: unknown } {
  const annotated = gold.source === "gold-jsonl" || gold.source === "gold-dir";
  const cats = opts.catalogs?.length ? new Set(opts.catalogs) : annotated ? null : new Set(preds.map((r) => r.source.catalogId));
  const pages = new Set([...gold.pages].filter((k) => !cats || cats.has(k.slice(0, k.lastIndexOf("#")))));
  gold = { ...gold, pages };
  const inScope = preds.filter((r) => gold.pages.has(pageKey(r.source.catalogId, r.source.pdfPageIndex)));
  const resolved = resolveGoldBoxes(
    gold.offers.filter((g) => gold.pages.has(pageKey(g.catalogId, g.pdfPageIndex))),
    preds,
  );
  // Every gold offer takes part in matching (so a record is not counted as unmatched because its gold kind is
  // filtered out); the kind filter then restricts what is scored. Gold without a kind (jsonl, dataset) is kept.
  const kindSet = opts.goldKinds?.length ? new Set(opts.goldKinds) : null;
  const scored = (g: GoldOffer) => !kindSet || g.kind == null || kindSet.has(g.kind);
  const all = matchRecords(resolved.offers, inScope);
  const goldIn = resolved.offers.filter(scored);
  const matches = all.matches.filter((m) => scored(m.gold));
  const unmatchedGold = all.unmatchedGold.filter(scored);
  const unmatchedPred = all.unmatchedPred;
  const G = goldIn.length;
  const notRej = matches.filter((m) => m.pred.state !== "rejected");
  const ver = matches.filter((m) => m.pred.state === "verified");

  const fieldAcc = {} as Record<CriticalField, Ratio>;
  const fieldPrec = {} as Record<CriticalField, Ratio>;
  const fieldErr = {} as Record<CriticalField, FieldErrors>;
  const perRecordAllOk = new Map<Match, boolean>();
  const fieldResults = new Map<Match, Partial<Record<CriticalField, boolean>>>();
  for (const m of ver) fieldResults.set(m, {});
  for (const f of CRITICAL_FIELDS) {
    let n = 0;
    let d = 0;
    let pn = 0;
    let pd = 0;
    let sw = 0;
    let ns = 0;
    for (const m of ver) {
      const ok = compareField(f, m.gold.fields, m.pred);
      if (ok == null) continue;
      d++;
      if (ok) n++;
      else if (statesField(f, m.pred)) sw++;
      else ns++;
      if (predHasField(f, m.pred)) {
        pd++;
        if (ok) pn++;
      }
      fieldResults.get(m)![f] = ok;
    }
    fieldAcc[f] = ratio(n, d);
    fieldPrec[f] = ratio(pn, pd);
    fieldErr[f] = { statedWrong: ratio(sw, d), notStated: ratio(ns, d), combined: ratio(sw + ns, d) };
  }
  for (const m of ver) perRecordAllOk.set(m, Object.values(fieldResults.get(m)!).every(Boolean));

  const priceFields = ["priceCents", "regularPriceCents"] as const;
  const priceWrong = (m: Match, stated: boolean) => priceFields.some((f) => compareField(f, m.gold.fields, m.pred) === false && predHasField(f, m.pred) === stated);
  const priceStatedWrong = ver.filter((m) => priceWrong(m, true)).length;
  const priceOmitted = ver.filter((m) => priceWrong(m, false)).length;
  const wrongPrice = ver.filter((m) => priceWrong(m, true) || priceWrong(m, false)).length;

  const byCatalog: Record<string, CatalogBreakdown> = {};
  for (const c of [...new Set(goldIn.map((g) => g.catalogId))].sort()) {
    const cv = ver.filter((m) => m.gold.catalogId === c);
    const fields = {} as Record<CriticalField, Ratio>;
    for (const f of CRITICAL_FIELDS) {
      const rs = cv.map((m) => fieldResults.get(m)![f]).filter((x): x is boolean => x != null);
      fields[f] = ratio(rs.filter(Boolean).length, rs.length);
    }
    byCatalog[c] = {
      goldOffers: goldIn.filter((g) => g.catalogId === c).length,
      verified: ratio(cv.length, goldIn.filter((g) => g.catalogId === c).length),
      allCriticalCorrect: ratio(cv.filter((m) => perRecordAllOk.get(m)).length, cv.length),
      fields,
    };
  }
  const allVerified = inScope.filter((r) => r.state === "verified");
  const priced = allVerified.filter((r) => typeof val(r, "priceCents") === "number" || typeof val(r, "regularPriceCents") === "number" || typeof val(r, "loyaltyPriceCents") === "number");
  const unsupported = priced.filter((r) => (["priceCents", "regularPriceCents", "loyaltyPriceCents"] as const).some((f) => priceSupported(r, f) === false)).length;

  const states = { all: {} as Record<string, number>, matched: {} as Record<string, number>, unmatched: {} as Record<string, number> };
  const stateReasons: Record<string, number> = {};
  const kinds: Record<string, number> = {};
  for (const r of inScope) {
    inc(states.all, r.state);
    inc(kinds, r.kind);
    if (r.state !== "verified") inc(stateReasons, `${r.state}:${r.stateReason ?? "none"}`);
  }
  for (const m of matches) inc(states.matched, m.pred.state);
  for (const r of unmatchedPred) inc(states.unmatched, r.state);
  const missedGoldByCatalog: Record<string, number> = {};
  for (const g of unmatchedGold) inc(missedGoldByCatalog, g.catalogId);

  const report: ExtractionReport = {
    scope: {
      goldOffers: G,
      annotatedPages: gold.pages.size,
      predRecordsInScope: inScope.length,
      predRecordsOutOfScope: preds.length - inScope.length,
      goldKinds: kindSet ? [...kindSet].sort() : "all",
      goldExcludedByKind: resolved.offers.length - G,
    },
    coverage: { anyState: ratio(matches.length, G), notRejected: ratio(notRej.length, G), verified: ratio(ver.length, G) },
    autoVerifiedShareOfMatched: ratio(ver.length, notRej.length),
    fieldAccuracyAmongVerified: fieldAcc,
    fieldPrecisionAmongVerified: fieldPrec,
    fieldErrorsAmongVerified: fieldErr,
    allCriticalCorrectAmongVerified: ratio([...perRecordAllOk.values()].filter(Boolean).length, perRecordAllOk.size),
    priceErrorsAmongVerified: { statedWrong: ratio(priceStatedWrong, ver.length), omittedPrinted: ratio(priceOmitted, ver.length), combined: ratio(wrongPrice, ver.length) },
    wrongPriceAmongVerified: ratio(wrongPrice, ver.length),
    unsupportedPriceAmongVerified: ratio(unsupported, priced.length),
    unmatchedVerifiedPriced: unmatchedPred.filter((r) => r.state === "verified" && r.kind !== "non_offer" && typeof val(r, "priceCents") === "number").length,
    states,
    stateReasons,
    kinds,
    missedGoldByCatalog,
    byCatalog,
    warnings: { predBboxWithoutPageSize: inScope.filter(bboxWithoutPageSize).length, goldBboxWithoutPageSize: resolved.unresolved },
  };
  const detail = {
    matches: matches.map((m) => ({ gold: m.gold.id, groupId: m.pred.source.groupId, page: m.pred.source.pdfPageIndex, catalogId: m.pred.source.catalogId, state: m.pred.state, overlap: m.overlap, nameSim: Math.round(m.nameSim * 100) / 100, fields: fieldResults.get(m) ?? null })),
    unmatchedGold: unmatchedGold.map((g) => ({ gold: g.id, catalogId: g.catalogId, page: g.pdfPageIndex })),
    unmatchedPred: unmatchedPred.map((r) => ({ groupId: r.source.groupId, catalogId: r.source.catalogId, page: r.source.pdfPageIndex, state: r.state, kind: r.kind })),
  };
  return { report, detail };
}

// ---------------------------------------------------------------- CLI

function main(argv: string[]) {
  const preds: string[] = [];
  let goldArg: string | null = null;
  let out: string | null = null;
  let catalogs: string[] | undefined;
  let goldKinds: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--pred") preds.push(argv[++i]);
    else if (argv[i] === "--gold") goldArg = argv[++i];
    else if (argv[i] === "--out") out = argv[++i];
    else if (argv[i] === "--catalogs") catalogs = argv[++i].split(",").filter(Boolean);
    else if (argv[i] === "--gold-kinds") goldKinds = parseGoldKinds(argv[++i]);
  }
  if (!preds.length || !goldArg) {
    console.error("usage: npx tsx evals/v2/extraction.ts --pred <run dir|records.jsonl> [--pred …] --gold dataset|<gold dir>|<gold.jsonl>|<catalog.json> [--gold-kinds priced|k1,k2] [--catalogs a,b] [--out <file outside repo>]");
    process.exit(2);
  }
  const gold = loadGold(goldArg);
  const pred = loadPred(preds);
  if (goldKinds && gold.source !== "gold-dir") console.log("note: --gold-kinds only filters record-shaped gold (--gold <dir>); this gold carries no kinds");
  const { report: r, detail } = scoreExtraction(gold, pred.records, { catalogs, goldKinds });
  const dev = goldArg === "dataset" || resolve(goldArg).toLowerCase().startsWith(resolve(REPO_ROOT).toLowerCase());
  const label = dev ? "dev (extractor tuned on these catalogs)" : "independent (isolated gold; first scoring only)";
  const f = (x: Ratio) => `${x.n}/${x.d} = ${x.rate == null ? "n/a" : (x.rate * 100).toFixed(2) + " %"}${x.ci95 ? ` [${(x.ci95[0] * 100).toFixed(1)}–${(x.ci95[1] * 100).toFixed(1)}]` : ""}`;
  const meta = {
    scorer: `extraction ${EXTRACTION_SCORER_VERSION}`,
    scorerSha256: sha256(readFileSync(new URL(import.meta.url)).toString("utf8").replace(/\r\n/g, "\n")),
    goldSha256: gold.sha256,
    goldSource: gold.source,
    predSha256: pred.sha256,
    pipelineVersions: pred.pipelineVersions,
    label,
    usd: 0,
    startedAt: new Date().toISOString(),
  };
  console.log(`extraction benchmark — ${label}`);
  console.log(`scorer ${meta.scorer} (${meta.scorerSha256.slice(0, 12)})  gold ${gold.sha256.slice(0, 12)} [${gold.source}]  pred ${pred.sha256.slice(0, 12)}  pipeline ${pred.pipelineVersions.join(",")}  usd 0`);
  console.log(`scope                gold offers ${r.scope.goldOffers} on ${r.scope.annotatedPages} pages; records in scope ${r.scope.predRecordsInScope} (out of scope ${r.scope.predRecordsOutOfScope}); gold kinds ${r.scope.goldKinds === "all" ? "all" : r.scope.goldKinds.join(",")} (excluded ${r.scope.goldExcludedByKind})`);
  const w = r.warnings;
  if (w.predBboxWithoutPageSize || w.goldBboxWithoutPageSize)
    console.log(`WARNING layout: ${w.predBboxWithoutPageSize} in-scope records have a bbox but no usable source.pageSize; ${w.goldBboxWithoutPageSize} gold boxes have no page size (gold or prediction) — those match by name only`);
  console.log(`coverage any state   ${f(r.coverage.anyState)}`);
  console.log(`coverage not rejected ${f(r.coverage.notRejected)}   (X2 target ≥ 98 %, counting needs_review)`);
  console.log(`coverage verified    ${f(r.coverage.verified)}`);
  console.log(`auto-verified share  ${f(r.autoVerifiedShareOfMatched)}   (X2 target ≥ 85 %)`);
  const pe = r.priceErrorsAmongVerified;
  console.log(`price stated and wrong | verified   ${f(pe.statedWrong)}   (X2 target 0)`);
  console.log(`printed price omitted | verified    ${f(pe.omittedPrinted)}`);
  console.log(`price wrong or omitted | verified   ${f(pe.combined)}   (combined; a record may be in both parts)`);
  console.log(`unsupported price | verified ${f(r.unsupportedPriceAmongVerified)}   (evidence text lacks the price digits)`);
  console.log(`all critical fields correct | verified ${f(r.allCriticalCorrectAmongVerified)}`);
  console.log("  field              accuracy (gold prints it)            precision (record states it)        stated wrong      not stated");
  const nd = (x: Ratio) => `${x.n}/${x.d}`;
  for (const k of CRITICAL_FIELDS)
    console.log(`  ${k.padEnd(18)} ${f(r.fieldAccuracyAmongVerified[k]).padEnd(36)} ${f(r.fieldPrecisionAmongVerified[k]).padEnd(35)} ${nd(r.fieldErrorsAmongVerified[k].statedWrong).padEnd(17)} ${nd(r.fieldErrorsAmongVerified[k].notStated)}`);
  console.log("per catalog (verified records): verified/gold, all critical correct, then field correct n/d");
  for (const [c, b] of Object.entries(r.byCatalog))
    console.log(`  ${c}  verified ${nd(b.verified)}  all-critical ${nd(b.allCriticalCorrect)}  ${CRITICAL_FIELDS.map((k) => `${k} ${nd(b.fields[k])}`).join("  ")}`);
  console.log(`verified priced records with no gold match: ${r.unmatchedVerifiedPriced}`);
  console.log("states:", JSON.stringify(r.states));
  console.log("non-verified reasons:", JSON.stringify(r.stateReasons));
  console.log("kinds:", JSON.stringify(r.kinds));
  console.log("missed gold by catalog:", JSON.stringify(r.missedGoldByCatalog));
  if (out) writeOutsideRepo(out, { meta, report: r, detail });
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase().endsWith(join("evals", "v2", "extraction.ts"))) main(process.argv.slice(2));
