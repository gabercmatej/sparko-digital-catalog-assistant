/**
 * Reader for Lead 2's extraction output (CONTRACTS §3) and its normalisation into offer candidates.
 * Every text in a record is untrusted PDF data: it is sanitised, length-capped and never interpreted.
 * A record enters a dataset only when `state == "verified"` or a reviewer override accepts it.
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { canonicalBrand } from "../../../src/lib/catalog/identity";
import { isIsoDate } from "../../../src/lib/offerPhase";
import { sha256 } from "./fsutil";

const bbox = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const field = z
  .object({
    value: z.unknown(),
    evidence: z.array(z.object({ bbox: bbox.optional(), text: z.string().optional(), method: z.string() }).passthrough()).default([]),
    confidence: z.number().min(0).max(1).optional(),
    agreement: z.string().optional(),
  })
  .passthrough();
export type RecordField = z.infer<typeof field>;

export const recordSchema = z
  .object({
    schema: z.literal("sparko.extract.record/1"),
    source: z
      .object({
        pdfSha256: z.string().regex(/^[0-9a-f]{64}$/),
        sourceFile: z.string(),
        catalogId: z.string().regex(/^[a-z0-9-]+$/),
        pdfPageIndex: z.number().int().nonnegative(),
        printedPageLabel: z.string().nullable(),
        groupId: z.string().min(1),
        groupBbox: bbox,
        pipelineVersion: z.string(),
        /** Not in §3 v1 (requested from Lead 2): page size in PDF points, needed to normalise bboxes. */
        pageSize: z.object({ width: z.number().positive(), height: z.number().positive() }).optional(),
      })
      .passthrough(),
    kind: z.enum(["priced_offer", "percent_off_product", "percent_off_range", "coupon", "multibuy", "from_price", "non_offer"]),
    fields: z.record(z.string(), field),
    checks: z.array(z.object({ rule: z.string(), pass: z.boolean(), detail: z.string().optional() }).passthrough()).default([]),
    state: z.enum(["verified", "needs_review", "rejected"]),
    stateReason: z.string().nullable().optional(),
    review: z.object({ by: z.string().nullable(), at: z.string().nullable(), note: z.string().nullable() }).partial().optional(),
    packshot: z.object({ method: z.string(), bbox: bbox.optional(), contentHash: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();
export type ExtractionRecord = z.infer<typeof recordSchema>;

export const runSchema = z
  .object({
    schema: z.literal("sparko.extract.run/1"),
    complete: z.literal(true),
    pdfSha256: z.string().regex(/^[0-9a-f]{64}$/),
    sourceFile: z.string(),
    catalogId: z.string().regex(/^[a-z0-9-]+$/),
    pipelineVersion: z.string(),
    pages: z.number().int().positive(),
    vision: z.object({ mode: z.string(), usd: z.number().optional() }).passthrough(),
    catalogMeta: z.record(z.string(), z.unknown()).optional(),
    /** Not in §3 v1 (requested from Lead 2): PDF page sizes in points, by 0-based page index. */
    pageSizes: z.record(z.string(), z.object({ width: z.number().positive(), height: z.number().positive() })).optional(),
  })
  .passthrough();
export type ExtractionRun = z.infer<typeof runSchema>;

export const overrideSchema = z.object({
  pdfSha256: z.string(),
  groupId: z.string(),
  field: z.string().min(1),
  value: z.unknown(),
  by: z.string().min(1),
  at: z.string().min(1),
  note: z.string().nullable().optional(),
});
export type Override = z.infer<typeof overrideSchema>;

export type LoadedRun = { run: ExtractionRun; records: ExtractionRecord[]; recordsSha256: string; problems: string[] };

/** Reads and validates `run.json` + `records.jsonl` of an extraction directory. Problems are reported, not thrown. */
export function readExtraction(dir: string): LoadedRun {
  const problems: string[] = [];
  const runRaw = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8"));
  const run = runSchema.safeParse(runRaw);
  if (!run.success) throw new Error(`run.json is not a complete sparko.extract.run/1: ${run.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
  if (run.data.vision.mode === "on" || (run.data.vision.usd ?? 0) > 0) problems.push("run used paid vision; S7 accepts vision off / cache-only only");
  const text = fs.readFileSync(path.join(dir, "records.jsonl"), "utf8");
  const records: ExtractionRecord[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const r = recordSchema.safeParse(JSON.parse(line));
    if (!r.success) problems.push(`records.jsonl line ${i + 1}: ${r.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join("; ")}`);
    else if (r.data.source.pdfSha256 !== run.data.pdfSha256 || r.data.source.catalogId !== run.data.catalogId) problems.push(`records.jsonl line ${i + 1}: belongs to another PDF/catalog`);
    else records.push(r.data);
  });
  return { run: run.data, records, recordsSha256: sha256(text), problems };
}

export function readOverrides(files: string[]): { overrides: Override[]; sha256: string | null; problems: string[] } {
  const overrides: Override[] = [];
  const problems: string[] = [];
  const texts: string[] = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, "utf8");
    texts.push(text);
    text.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      const r = overrideSchema.safeParse(JSON.parse(line));
      if (r.success) overrides.push(r.data);
      else problems.push(`${path.basename(f)} line ${i + 1}: invalid override`);
    });
  }
  return { overrides, sha256: texts.length ? sha256(texts.join("\n")) : null, problems };
}

// ------------------------------------------------------------------ sanitising untrusted text

/** Trimmed, single-line, no control characters, at most `max` chars. */
export function cleanText(value: unknown, max = 120): string | null {
  if (typeof value !== "string") return null;
  const t = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

const INSTRUCTION_RE =
  /\b(ignore|disregard|forget)\b.{0,40}\b(instruction|previous|above|prompt|rules?)|\bsystem prompt\b|\byou are (now )?(an? )?(ai|assistant|chatgpt|claude)\b|\b(ignoriraj|pozabi)\b.{0,40}\b(navodil|pravil)|<\s*\/?\s*(script|system|instructions?)\b|\bassistant\s*:/i;

/** True when a text reads like an instruction to a model (it is data and goes to review, never into a dataset). */
export function looksLikeInstructions(text: string): boolean {
  return INSTRUCTION_RE.test(text);
}

// ------------------------------------------------------------------ normalisation

export const CATEGORY_SLUGS = new Set(
  "sadje prigrizki pekovsko kruh drugo otroci meso kava zelenjava prilogi dom sladko perutnina mesni-izdelki ribe zamrznjeno osnovna-zivila namazi omake slascice kosilo sokovi pijace sir mlecni-izdelki sladkarije jogurti zacimbe zajtrk malica zita testenine vecerja otroska-hrana grickalke voda pivo alkoholne-pijace nega cistila gospodinjstvo higiena vino hisni-ljubljencki kuhinja vrt caj tekstil".split(
    " ",
  ),
);

export type Candidate = {
  key: string; // pdfSha256:groupId
  groupId: string;
  catalogId: string;
  pdfPageIndex: number;
  printedPageLabel: string | null;
  name: string;
  brand: string | null;
  descriptor: string | null;
  packSize: string;
  quantity: { amount: number; unit: "g" | "kg" | "ml" | "l" | "kos" } | null;
  category: string;
  priceCents: number;
  priceKind: "catalog_price" | "loyalty_price" | "coupon_price";
  regularPriceCents: number | null;
  discountPercent: number | null;
  unitPrice: { cents: number; per: "kg" | "l" } | null;
  spPlusRequired: boolean;
  couponRequired: boolean;
  conditionNote: string | null;
  validFrom: string | null;
  validTo: string | null;
  storeScope: string | null;
  /** Normalised 0..1 box (page fraction, origin top-left). */
  bbox: { x: number; y: number; width: number; height: number };
  sourceQuote: string;
  pipelineVersion: string;
  overridden: boolean;
};

export type ReviewItem = { key: string; groupId: string; pdfPageIndex: number; kind: string; reason: string; question: string; fields: Record<string, unknown> };
export type NonPriced = { catalogId: string; page: number; kind: string; text: string };

export type Normalised = {
  candidates: Candidate[];
  review: ReviewItem[];
  rejected: { key: string; reason: string }[];
  nonPriced: NonPriced[];
  counts: { records: number; accepted: number; review: number; rejected: number; nonPriced: number; overridden: number };
};

const UNITS = new Set(["g", "kg", "ml", "l", "kos"]);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
const decimal = (n: number) => String(n).replace(".", ",");

function packOf(f: Record<string, unknown>): { packSize: string; quantity: Candidate["quantity"] } | null {
  const q = num(f.packQuantity);
  const unit = typeof f.packUnit === "string" && UNITS.has(f.packUnit) ? (f.packUnit as NonNullable<Candidate["quantity"]>["unit"]) : null;
  if (q == null || q <= 0 || !unit) return null;
  const count = int(f.packCount);
  if (count != null && count > 1) {
    const total = Math.round(q * count * 1000) / 1000;
    return { packSize: `${count} x ${decimal(q)} ${unit}`, quantity: { amount: total, unit } };
  }
  return { packSize: `${decimal(q)} ${unit}`, quantity: { amount: q, unit } };
}

const keyOf = (r: ExtractionRecord) => `${r.source.pdfSha256}:${r.source.groupId}`;

/** Applies overrides, decides acceptance and maps accepted priced records to offer candidates. */
export function normaliseRecords(loaded: LoadedRun, overrides: Override[]): Normalised {
  const byKey = new Map<string, Override[]>();
  for (const o of overrides) byKey.set(`${o.pdfSha256}:${o.groupId}`, [...(byKey.get(`${o.pdfSha256}:${o.groupId}`) ?? []), o]);
  const out: Normalised = { candidates: [], review: [], rejected: [], nonPriced: [], counts: { records: 0, accepted: 0, review: 0, rejected: 0, nonPriced: 0, overridden: 0 } };
  const pageSizes = loaded.run.pageSizes ?? {};

  for (const r of loaded.records) {
    out.counts.records++;
    const key = keyOf(r);
    const ovs = (byKey.get(key) ?? []).sort((a, b) => a.at.localeCompare(b.at));
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r.fields)) values[k] = v.value;
    let state = r.state as string;
    let overridden = false;
    for (const o of ovs) {
      overridden = true;
      if (o.field === "state") state = String(o.value);
      else values[o.field] = o.value;
    }
    if (overridden) out.counts.overridden++;
    const accepted = state === "verified" || (overridden && state !== "rejected" && ovs.some((o) => o.field === "state" && o.value === "verified"));
    const evidenceText = Object.values(r.fields)
      .flatMap((f) => f.evidence.map((e) => e.text ?? ""))
      .join(" ");
    const ask = (reason: string, question: string) => {
      out.review.push({ key, groupId: r.source.groupId, pdfPageIndex: r.source.pdfPageIndex, kind: r.kind, reason, question, fields: values });
      out.counts.review++;
    };

    if (state === "rejected" || r.kind === "non_offer") {
      out.rejected.push({ key, reason: r.stateReason ?? (r.kind === "non_offer" ? "non_offer" : "rejected") });
      out.counts.rejected++;
      continue;
    }
    // Text that reads like an instruction is review material even when the extractor called it verified.
    const allText = [evidenceText, ...Object.values(values).filter((v): v is string => typeof v === "string")].join(" ");
    if (looksLikeInstructions(allText)) {
      ask("text_looks_like_instructions", "Besedilo skupine je podobno navodilu; preveri, ali gre res za ponudbo.");
      continue;
    }
    if (r.kind !== "priced_offer") {
      // Non-priced promotions (percent off, coupons, multibuy, from-price) are recorded as typed exclusions.
      out.nonPriced.push({ catalogId: r.source.catalogId, page: r.source.pdfPageIndex + 1, kind: r.kind, text: cleanText(evidenceText, 200) ?? r.kind });
      out.counts.nonPriced++;
      continue;
    }
    if (!accepted) {
      ask(r.stateReason ?? "needs_review", "Preveri ime, ceno, pakiranje in veljavnost skupine.");
      continue;
    }
    if (values.loyaltyRequired === "app") {
      ask("loyalty_app_unsupported", "Cena velja samo v aplikaciji; aplikacija tega pogoja še ne podpira.");
      continue;
    }
    const size = r.source.pageSize ?? pageSizes[String(r.source.pdfPageIndex)];
    if (!size) {
      ask("page_size_unknown", "Velikost strani PDF ni znana; okvirja ponudbe ni mogoče umestiti.");
      continue;
    }
    const name = cleanText(values.name);
    const price = int(values.loyaltyRequired === "spar_plus" ? (values.loyaltyPriceCents ?? values.priceCents) : values.priceCents);
    const pack = packOf(values);
    if (!name || price == null || price <= 0 || !pack) {
      ask(!name ? "name_missing" : !pack ? "pack_size_missing" : "price_missing", "Manjka ime, cena ali pakiranje; ne ugibamo.");
      continue;
    }
    const regular = int(values.regularPriceCents);
    const discount = int(values.discountPercent);
    const unitCents = int(values.unitPriceCents);
    const unitPer = typeof values.unitPriceUnit === "string" ? values.unitPriceUnit.toLowerCase().replace(/^\/|^1\s*/, "") : null;
    const [x0, y0, x1, y1] = r.source.groupBbox;
    const clamp = (v: number) => Math.min(1, Math.max(0, Math.round(v * 1e4) / 1e4));
    const box = { x: clamp(x0 / size.width), y: clamp(y0 / size.height), width: clamp((x1 - x0) / size.width), height: clamp((y1 - y0) / size.height) };
    if (box.width <= 0 || box.height <= 0) {
      ask("bbox_invalid", "Okvir ponudbe je prazen.");
      continue;
    }
    const cat = typeof values.category === "string" ? values.category.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : "";
    const conditions = Array.isArray(values.conditions) ? values.conditions.map((c) => cleanText(c, 80)).filter(Boolean) : [];
    const loyalty = values.loyaltyRequired;
    out.candidates.push({
      key,
      groupId: r.source.groupId,
      catalogId: r.source.catalogId,
      pdfPageIndex: r.source.pdfPageIndex,
      printedPageLabel: cleanText(r.source.printedPageLabel, 10),
      name,
      brand: canonicalBrand(cleanText(values.brand, 60)),
      descriptor: cleanText(values.variant, 80),
      packSize: pack.packSize,
      quantity: pack.quantity,
      category: CATEGORY_SLUGS.has(cat) ? cat : "drugo",
      priceCents: price,
      priceKind: loyalty === "spar_plus" ? "loyalty_price" : loyalty === "coupon" ? "coupon_price" : "catalog_price",
      regularPriceCents: regular != null && regular > price ? regular : null,
      discountPercent: discount != null && discount >= 1 && discount <= 90 ? discount : null,
      unitPrice: unitCents != null && unitCents > 0 && (unitPer === "kg" || unitPer === "l") ? { cents: unitCents, per: unitPer } : null,
      spPlusRequired: loyalty === "spar_plus",
      couponRequired: loyalty === "coupon",
      conditionNote: conditions.length ? conditions.join("; ").slice(0, 160) : null,
      validFrom: isIsoDate(values.validFrom) ? values.validFrom : null,
      validTo: isIsoDate(values.validTo) ? values.validTo : null,
      storeScope: cleanText(values.storeScope, 80),
      bbox: box,
      sourceQuote: cleanText(evidenceText, 300) ?? name,
      pipelineVersion: r.source.pipelineVersion,
      overridden,
    });
    out.counts.accepted++;
  }
  return out;
}
