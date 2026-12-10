/**
 * Validates src/data/catalog.json (version 3: the user-facing catalogs, any number; retired V3.1 catalogs live in historical.json), its audit trail
 * src/data/catalog-sources.json, src/data/historical.json (earlier catalogs, never current) and
 * src/data/future-promos.json (DEMO MOCK): schema, referential integrity, per-catalog page/placement geometry,
 * asset paths (exact case) + real WebP dimensions, price/discount consistency (no regular price or percentage
 * that is not consistent with the printed price), offer-level validity (general dates, page rules mapped through
 * printed page labels, printed per-offer dates with evidence), store restrictions (DESPAR Koper, SPAR Online),
 * per-page coverage (indexed + excluded = printed offers), whole-pack recipe totals and the future-promo rules.
 * Exit code 1 on any error.
 *
 * Run: npx tsx scripts/validate-data.ts   (npm run validate:data)
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import raw from "../src/data/catalog.json";
import rawSources from "../src/data/catalog-sources.json";
import rawPromos from "../src/data/future-promos.json";
import rawHistorical from "../src/data/historical.json";
import rawAliases from "../src/data/id-aliases.json";
import { catalogAssetFindings, existsExactCase as existsIn, type AssetFinding } from "../src/lib/catalog/assetPolicy";
import { canonicalBrand, identityKeyOf } from "../src/lib/catalog/identity";
import { createIdResolver, validateAliases } from "../src/lib/catalog/resolve";
import { isUserFacingCatalog } from "../src/lib/catalogRetention";
import { isIsoDate, ljubljanaDay } from "../src/lib/offerPhase";
import { catalogDataSchema, futurePromoDataSchema, historicalDataSchema } from "../src/lib/schemas";

type Sources = {
  products: Record<string, { imageProvenance: string }>;
  offers: Record<string, { sourceQuote: string; validityEvidence: string | null; verificationMethod: string; verificationNotes: string | null }>;
  excluded: Record<string, { page: number; text?: string; reason?: string }[]>;
  pages: Record<string, Record<string, { theme: string | null; offersOnPage: number | null; notes: string | null }>>;
};
const sources = rawSources as unknown as Sources;
/**
 * Reference date ("today" for the current / expired report lines): `--as-of=YYYY-MM-DD`, else SPARKO_REFERENCE_DATE,
 * else the real Europe/Ljubljana day. Only reporting and warnings depend on it, never an error, so the same data
 * validates the same way on any day.
 */
const REFERENCE_DATE = referenceDate();
function referenceDate(): string {
  const arg = process.argv.find((a) => a.startsWith("--as-of="))?.slice("--as-of=".length);
  const value = arg ?? process.env.SPARKO_REFERENCE_DATE ?? ljubljanaDay(new Date());
  if (!isIsoDate(value)) {
    console.error(`ERROR reference date ${JSON.stringify(value)} is not a real YYYY-MM-DD date`);
    process.exit(1);
  }
  return value;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const errors: string[] = [];
const warnings: string[] = [];
const notes: string[] = [];
const err = (m: string) => errors.push(m);
const warn = (m: string) => warnings.push(m);
/** Catalog asset files: missing ones are errors for user-facing catalogs, one summary note per other catalog. */
function reportAssets(label: string, findings: AssetFinding[]) {
  for (const f of findings) if (f.level === "error") err(f.message);
  const n = findings.filter((f) => f.level === "note");
  if (n.length) notes.push(`${label}: ${n.length} asset file(s) missing, not user-facing (e.g. ${n[0].message.replace(`${label}: `, "")})`);
}

const parsed = catalogDataSchema.safeParse(raw);
if (!parsed.success) {
  for (const issue of parsed.error.issues) err(`schema: ${issue.path.join(".")}: ${issue.message}`);
  report();
}
const data = parsed.data!;
const { catalogs, products, offers, placements, recipes } = data;

// ------------------------------------------------------------- unique IDs
function unique(kind: string, ids: string[]) {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) err(`duplicate ${kind} id: ${id}`);
    seen.add(id);
  }
  return seen;
}
unique("catalog", catalogs.map((c) => c.id));
const productIds = unique("product", products.map((p) => p.id));
unique("offer", offers.map((o) => o.id));
unique("placement", placements.map((p) => p.id));
unique("recipe", recipes.map((r) => r.id));
// Data-driven: any number of user-facing catalogs; Home order is the stored homeOrder, not a fixed id.
if (catalogs.length === 0) err("no user-facing catalog");
unique("catalog homeOrder", catalogs.map((c) => String(c.homeOrder)));
const homeFirst = [...catalogs].sort((a, b) => (a.homeOrder ?? Infinity) - (b.homeOrder ?? Infinity))[0];
if (homeFirst && catalogs[0]?.id !== homeFirst.id) warn(`catalog order: ${catalogs[0]?.id} is listed first but ${homeFirst.id} has the lowest homeOrder`);
if (!catalogs.some((c) => c.validFrom <= REFERENCE_DATE && REFERENCE_DATE <= c.validTo))
  warn(`no catalog is valid on the reference date ${REFERENCE_DATE} (archive mode)`);

// ------------------------------------------------------------- asset helpers
/** Exists with exact case on every path segment (Vercel is case-sensitive). */
function existsExactCase(publicPath: string): boolean {
  return existsIn(PUBLIC, publicPath);
}

/** Minimal WebP header parser (VP8 lossy, VP8L lossless, VP8X extended). */
function webpSize(file: string): { width: number; height: number } | null {
  const b = fs.readFileSync(file);
  if (b.length < 30 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8 ") {
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  return null;
}

function checkImage(label: string, img: { src: string; width: number; height: number }, requireFile = true) {
  if (!existsExactCase(img.src)) {
    if (requireFile) err(`${label}: missing asset (exact case) ${img.src}`);
    return;
  }
  if (!img.src.endsWith(".webp")) {
    warn(`${label}: not a WebP, dimensions not verified (${img.src})`);
    return;
  }
  const size = webpSize(path.join(PUBLIC, img.src));
  if (!size) err(`${label}: unreadable WebP header ${img.src}`);
  else if (size.width !== img.width || size.height !== img.height)
    err(`${label}: ${img.src} is ${size.width}x${size.height}, JSON says ${img.width}x${img.height}`);
}

// ------------------------------------------------------------- canonical source PDFs (S9 A4-05)
/**
 * The canonical source of a user-facing catalog is its PUBLISHED PDF (public/<pdfUrl>), recorded with its sha256 in
 * datasets/source-pdfs.json. The hand-downloaded original in the repo root is provenance only (untracked, may be absent).
 */
type SourcePdfRecord = { catalogs: Record<string, { path: string; sha256: string; bytes?: number }> };
const SOURCE_PDFS = path.join(ROOT, "datasets", "source-pdfs.json");
const sourcePdfs: SourcePdfRecord | null = (() => {
  try {
    return JSON.parse(fs.readFileSync(SOURCE_PDFS, "utf8")) as SourcePdfRecord;
  } catch {
    return null;
  }
})();
function checkCanonicalPdf(c: { id: string; pdfUrl: string; sourceFile: string }) {
  if (!isUserFacingCatalog(c.id)) {
    if (!fs.existsSync(path.join(ROOT, c.sourceFile))) warn(`catalog ${c.id}: source file ${c.sourceFile} not found in repo root`);
    return;
  }
  const rec = sourcePdfs?.catalogs?.[c.id];
  const published = `public${c.pdfUrl}`;
  if (!rec) return err(`catalog ${c.id}: no canonical source PDF hash in datasets/source-pdfs.json`);
  if (rec.path !== published) return err(`catalog ${c.id}: datasets/source-pdfs.json path ${rec.path} != published ${published}`);
  const file = path.join(ROOT, published);
  if (!fs.existsSync(file)) return; // the missing published PDF is reported by the asset policy above
  const h = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (h !== rec.sha256) err(`catalog ${c.id}: ${published} sha256 ${h.slice(0, 12)}... != recorded canonical ${String(rec.sha256).slice(0, 12)}...`);
}

// ------------------------------------------------------------- catalogs & pages
const catalogById = new Map(catalogs.map((c) => [c.id, c]));
const pageKeys = new Set<string>();
for (const c of catalogs) {
  // Asset files are required only for a catalog the retention policy shows to users (src/lib/catalogRetention.ts).
  reportAssets(`catalog ${c.id}`, catalogAssetFindings(c, { publicDir: PUBLIC, userFacing: isUserFacingCatalog(c.id), label: `catalog ${c.id}` }));
  if (!c.pdfUrl.startsWith(`/catalog/${c.id}/`)) warn(`catalog ${c.id}: pdfUrl outside /catalog/${c.id}/ (${c.pdfUrl})`);
  checkImage(`catalog ${c.id} cover`, c.cover, false);
  if (c.pages.length !== c.pageCount) err(`catalog ${c.id}: ${c.pages.length} page entries but pageCount=${c.pageCount}`);
  if (c.validFrom > c.validTo) err(`catalog ${c.id}: validFrom ${c.validFrom} after validTo ${c.validTo}`);
  checkCanonicalPdf(c);
  if (c.homeOrder === null) err(`catalog ${c.id}: current catalogs need a homeOrder`);
  for (const r of c.pageRules) {
    if (r.from > r.to) err(`catalog ${c.id}: page rule ${r.pdfPages.join(",")} from after to`);
    if (r.to <= c.validTo) warn(`catalog ${c.id}: page rule ${r.pdfPages.join(",")} does not extend the general validity`);
    r.pdfPages.forEach((n, i) => {
      if (n < 1 || n > c.pageCount) err(`catalog ${c.id}: page rule page ${n} outside 1..${c.pageCount}`);
      const label = c.pages[n - 1]?.printedPageLabel ?? null;
      if (label !== r.printedLabels[i]) err(`catalog ${c.id}: page rule PDF page ${n} printed label ${r.printedLabels[i]} != page label ${label}`);
    });
  }
  if ((c.retailer === "despar" || c.retailer === "spar-online") && !c.availability) err(`catalog ${c.id}: ${c.retailer} needs its store restriction`);
  const idx = new Set<number>();
  for (const p of c.pages) {
    if (idx.has(p.pdfPageIndex)) err(`catalog ${c.id}: duplicate page index ${p.pdfPageIndex}`);
    idx.add(p.pdfPageIndex);
    pageKeys.add(`${c.id}:${p.pdfPageIndex}`);
    if (p.pdfPageNumber !== p.pdfPageIndex + 1) err(`catalog ${c.id} page ${p.pdfPageIndex}: pdfPageNumber must be index+1`);
    if (p.pdfPageIndex >= c.pageCount) err(`catalog ${c.id} page ${p.pdfPageIndex}: index beyond pageCount`);
    checkImage(`${c.id} page ${p.pdfPageNumber} image`, p.image, false);
    checkImage(`${c.id} page ${p.pdfPageNumber} thumb`, p.thumb, false);
  }
}

// ------------------------------------------------------------- historical data (SPAR 41/26, INTERSPAR 14/26)
const histParsed = historicalDataSchema.safeParse(rawHistorical);
const histImages = new Set<string>();
if (!histParsed.success) {
  for (const issue of histParsed.error.issues) err(`historical schema: ${issue.path.join(".")}: ${issue.message}`);
} else {
  const h = histParsed.data;
  const earliestCurrent = catalogs.map((c) => c.validFrom).sort()[0];
  for (const c of h.catalogs) {
    if (catalogById.has(c.id)) err(`historical catalog ${c.id}: id also used by a current catalog`);
    // Historical catalogs are never user-facing unless the retention policy says so: their PDF / page files may be gone.
    reportAssets(
      `historical catalog ${c.id}`,
      catalogAssetFindings(c, { publicDir: PUBLIC, userFacing: isUserFacingCatalog(c.id), label: `historical catalog ${c.id}` }),
    );
    if (c.homeOrder !== null) err(`historical catalog ${c.id}: must not be on Home`);
  }
  for (const p of h.products) {
    if (productIds.has(p.id)) err(`historical product ${p.id}: id also used by a current product`);
    if (!existsExactCase(p.image.src)) err(`historical product ${p.id}: missing packshot ${p.image.src}`);
    histImages.add(p.image.src);
  }
  // S6 retention: printed validity is never edited, so a long-running historical offer (e.g. 44/26 Rosmarino,
  // printed to 30. 11.) may overlap the earliest current catalog (48/26 from 25. 11.). That is a warning, not an error;
  // a historical offer without a printed end is still an error.
  for (const o of h.offers) {
    if (!o.validity.to) err(`historical offer ${o.id}: missing printed end date`);
    else if (o.validity.to >= earliestCurrent) warn(`historical offer ${o.id}: printed end ${o.validity.to} overlaps the current catalogs (from ${earliestCurrent})`);
  }
  console.log(`Zgodovinski podatki (samo shranjeni izdelki): ${h.catalogs.map((c) => c.title).join(", ")} – ${h.products.length} izdelkov`);
}

// ------------------------------------------------------------- products, offers, placements
const offersByProduct = new Map<string, typeof offers>();
for (const o of offers) offersByProduct.set(o.productId, [...(offersByProduct.get(o.productId) ?? []), o]);
const referencedImages = new Set<string>();
for (const p of products) {
  checkImage(`product ${p.id}`, p.image);
  // A-04/A-02: live catalog products always carry an image state (all 763 do since S7); new data cannot drop it.
  // historical.json (pre-S7, 906 products) has none and is exempt; ProductImage renders an absent state as acceptable_source.
  if (!p.image.quality) err(`product ${p.id}: no image.quality (verified_clean / acceptable_source / needs_review / missing)`);
  if (!sources.products[p.id]?.imageProvenance) err(`product ${p.id}: no packshot provenance in catalog-sources.json`);
  if (!p.identityKey) err(`product ${p.id}: identityKey missing`);
  referencedImages.add(p.image.src);
  // C1 (Lead 1, additive): normalized size variants and the separate source crop are versioned assets too.
  for (const v of p.image.variants ?? []) { checkImage(`product ${p.id} variant`, v); referencedImages.add(v.src); }
  if (p.image.sourceCrop) { checkImage(`product ${p.id} sourceCrop`, p.image.sourceCrop); referencedImages.add(p.image.sourceCrop.src); }
  const own = offersByProduct.get(p.id) ?? [];
  if (own.length === 0) err(`product ${p.id}: no offer`);
  else if (own.length > 1) err(`product ${p.id}: ${own.length} offers (exactly one primary offer expected)`);
  if (p.isNew && p.newSource === null) err(`product ${p.id}: isNew without newSource`);
  if (!p.isNew && p.newSource !== null) err(`product ${p.id}: newSource ${p.newSource} but isNew is false`);
}
const offerById = new Map(offers.map((o) => [o.id, o]));
for (const o of offers) {
  if (!productIds.has(o.productId)) err(`offer ${o.id}: unknown product ${o.productId}`);
  const cat = catalogById.get(o.catalogId);
  if (!cat) err(`offer ${o.id}: unknown catalog ${o.catalogId}`);
  if (!placements.some((pl) => pl.offerId === o.id)) err(`offer ${o.id}: no placement`);
  if (o.priceKind === "loyalty_price" && !o.conditions.spPlusRequired) err(`offer ${o.id}: loyalty_price without spPlusRequired`);
  const src = sources.offers[o.id];
  if (!src?.sourceQuote) err(`offer ${o.id}: no printed source quote in catalog-sources.json`);
  else {
    const e = Math.floor(o.priceCents / 100);
    const c2 = String(o.priceCents % 100).padStart(2, "0");
    if (!src.sourceQuote.includes(`${e},${c2}`) && !src.sourceQuote.includes(`${e} ${c2}`)) warn(`offer ${o.id}: price ${e},${c2} not in its source quote`);
  }
  if (o.verification.status !== "verified") warn(`offer ${o.id}: verification ${o.verification.status}`);
  if (cat && (cat.retailer === "despar" || cat.retailer === "spar-online") && !o.availability.restricted)
    err(`offer ${o.id}: ${cat.title} offers must carry the store restriction`);
  if (o.availability.restricted && !o.availability.note) err(`offer ${o.id}: restricted without a note`);
  if (o.priceKind === "coupon_price" && !o.conditions.couponRequired) err(`offer ${o.id}: coupon_price without couponRequired`);
  if (o.regularPriceCents !== null && o.regularPriceCents <= o.priceCents)
    err(`offer ${o.id}: regular price ${o.regularPriceCents} not above price ${o.priceCents}`);
  if (o.regularPriceCents !== null && o.discountPercent !== null) {
    const computed = Math.round((1 - o.priceCents / o.regularPriceCents) * 100);
    if (Math.abs(computed - o.discountPercent) > 2)
      err(`offer ${o.id}: printed ${o.discountPercent}% vs computed ${computed}% from prices`);
  } else if (o.discountPercent !== null) {
    warn(`offer ${o.id}: discountPercent without regular price`);
  }
  // S7 additive fields: printed only, so the printed amount must appear in the source quote.
  if (o.lowestPrice30dCents != null) {
    const le = `${Math.floor(o.lowestPrice30dCents / 100)},${String(o.lowestPrice30dCents % 100).padStart(2, "0")}`;
    if (!(src?.sourceQuote ?? "").includes(le)) err(`offer ${o.id}: lowest 30-day price ${le} not in its printed source quote`);
  }
  for (const pr of o.promotions ?? [])
    if (!(src?.sourceQuote ?? "").toLowerCase().includes(pr.text.toLowerCase().slice(0, 20)))
      warn(`offer ${o.id}: promotion text "${pr.text.slice(0, 40)}" not found in its source quote`);
  const v = o.validity;
  if (v.from && v.to && v.from > v.to) err(`offer ${o.id}: validity from ${v.from} after to ${v.to}`);
  if (v.status === "explicit" && (!v.from || !v.to)) warn(`offer ${o.id}: explicit validity without both dates`);
  if (v.status !== "unknown" && !src?.validityEvidence) err(`offer ${o.id}: validity ${v.status} without evidence`);
  if (v.status === "unknown" && (v.from || v.to)) err(`offer ${o.id}: unknown validity must not carry dates`);
  if (v.status === "unknown") err(`offer ${o.id}: every V3.1 offer needs printed validity`);
  const pl0 = placements.find((pl) => pl.offerId === o.id);
  const rule = cat && pl0 ? cat.pageRules.find((r) => r.pdfPages.includes(pl0.pdfPageNumber)) : undefined;
  if (cat && v.status === "catalog_default" && (v.from !== cat.validFrom || v.to !== cat.validTo))
    err(`offer ${o.id}: catalog_default validity ${v.from}..${v.to} differs from the catalog ${cat.validFrom}..${cat.validTo}`);
  if (cat && rule && v.status === "catalog_default") err(`offer ${o.id}: page ${pl0!.pdfPageNumber} has a page rule (${rule.to}) but the offer uses the general dates`);
  if (cat && v.to && v.to > cat.validTo && !rule && !(src?.validityEvidence ?? "").includes("»"))
    err(`offer ${o.id}: validity ends ${v.to} after the general catalog validity ${cat.validTo} without a page rule or printed evidence`);
  if (cat && v.from && v.from < cat.validFrom) warn(`offer ${o.id}: printed validity starts ${v.from} before the catalog ${cat.validFrom} (${src?.validityEvidence?.slice(0, 80)})`);
}
for (const pl of placements) {
  const o = offerById.get(pl.offerId);
  if (!o) err(`placement ${pl.id}: unknown offer ${pl.offerId}`);
  const cat = catalogById.get(pl.catalogId);
  if (!cat) err(`placement ${pl.id}: unknown catalog ${pl.catalogId}`);
  if (o && o.catalogId !== pl.catalogId) err(`placement ${pl.id}: catalogId ${pl.catalogId} != offer catalogId ${o.catalogId}`);
  const page = cat?.pages.find((p) => p.pdfPageIndex === pl.pdfPageIndex);
  if (cat && !page) err(`placement ${pl.id}: page index ${pl.pdfPageIndex} not in catalog ${pl.catalogId}`);
  if (cat && pl.pdfPageIndex >= cat.pageCount) err(`placement ${pl.id}: page index ${pl.pdfPageIndex} beyond pageCount ${cat.pageCount}`);
  if (pl.pdfPageNumber !== pl.pdfPageIndex + 1) err(`placement ${pl.id}: pdfPageNumber must be index+1`);
  if (page && pl.printedPageLabel !== page.printedPageLabel)
    warn(`placement ${pl.id}: printedPageLabel ${pl.printedPageLabel} differs from page (${page.printedPageLabel})`);
  const b = pl.bbox;
  const eps = 1e-6;
  if (b.x < 0 || b.y < 0 || b.x + b.width > 1 + eps || b.y + b.height > 1 + eps)
    err(`placement ${pl.id}: bbox out of [0,1] (${JSON.stringify(b)})`);
}
// no overlapping boxes on the same page
const byPage = new Map<string, typeof placements>();
for (const pl of placements) byPage.set(`${pl.catalogId}:${pl.pdfPageIndex}`, [...(byPage.get(`${pl.catalogId}:${pl.pdfPageIndex}`) ?? []), pl]);
for (const list of byPage.values())
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i].bbox;
      const c = list[j].bbox;
      if (a.x < c.x + c.width && c.x < a.x + a.width && a.y < c.y + c.height && c.y < a.y + a.height)
        warn(`placements ${list[i].id} and ${list[j].id} overlap`);
    }

// packshots on disk that no product references (stale assets)
const legacyImagesFile = path.join(ROOT, "scripts", "catalog", "images", "legacy-images.json");
const legacyImages = new Set<string>(
  fs.existsSync(legacyImagesFile)
    ? Object.values((JSON.parse(fs.readFileSync(legacyImagesFile, "utf8")) as { images: Record<string, { src: string }> }).images).map((i) => i.src)
    : [],
);
const productDir = path.join(PUBLIC, "products");
if (fs.existsSync(productDir))
  for (const f of fs.readdirSync(productDir))
    // versioned asset directories (products/v2, v2-source) are checked per product above; legacy packshots the
    // image migration replaced stay on disk for `images apply --revert` (scripts/catalog/images/legacy-images.json)
    if (fs.statSync(path.join(productDir, f)).isFile() && !referencedImages.has(`/products/${f}`) && !histImages.has(`/products/${f}`) && !legacyImages.has(`/products/${f}`))
      warn(`unreferenced packshot public/products/${f}`);

const percentOffers = offers.filter((o) => o.discountPercent !== null).length;
if (percentOffers < 10) err(`only ${percentOffers} offers with a printed discount percentage (need >= 10 for the discount ranking)`);
if (products.some((p) => p.newSource === "demo_editorial")) err("V3.1 data must not contain demo_editorial NOVO flags (printed badges only)");

// ------------------------------------------------------------- coverage (indexed + excluded = printed offers per page)
const coverageLines: string[] = [];
for (const c of catalogs) {
  const pages = sources.pages[c.id] ?? {};
  const excluded = sources.excluded[c.id] ?? [];
  let printed = 0;
  for (let n = 1; n <= c.pageCount; n++) {
    const pg = pages[String(n)];
    if (!pg) {
      err(`coverage ${c.id}: PDF page ${n} has no coverage entry`);
      continue;
    }
    const indexed = placements.filter((pl) => pl.catalogId === c.id && pl.pdfPageNumber === n).length;
    const ex = excluded.filter((e) => e.page === n).length;
    if (pg.offersOnPage === null) warn(`coverage ${c.id}: PDF page ${n} has no printed-offer count`);
    else if (pg.offersOnPage !== indexed + ex) err(`coverage ${c.id}: PDF page ${n} prints ${pg.offersOnPage} offers, indexed ${indexed} + excluded ${ex}`);
    printed += pg.offersOnPage ?? 0;
  }
  const own = offers.filter((o) => o.catalogId === c.id);
  const current = own.filter((o) => o.validity.from! <= REFERENCE_DATE && REFERENCE_DATE <= o.validity.to!).length;
  coverageLines.push(`  ${c.title}: natisnjenih ${printed}, indeksiranih ${own.length}, izločenih ${excluded.length}, aktualnih ${REFERENCE_DATE}: ${current}`);
}

// ------------------------------------------------------------- recipes
const recipeTotals: string[] = [];
for (const r of recipes) {
  let total = 0;
  let worst = 0; // at regular price for card/coupon-only lines
  for (const ing of r.ingredients) {
    const o = offerById.get(ing.offerId);
    if (!o) {
      err(`recipe ${r.id}: unknown offer ${ing.offerId}`);
      continue;
    }
    if (o.priceUnit !== "pack") err(`recipe ${r.id}: ${o.id} is priced per ${o.priceUnit}, recipes use whole packs only`);
    const conditional = o.conditions.spPlusRequired || o.conditions.couponRequired;
    total += ing.packsNeeded * o.priceCents;
    if (conditional) {
      if (o.regularPriceCents === null) {
        err(`recipe ${r.id}: ${o.id} needs card/coupon but has no known regular price`);
        worst += ing.packsNeeded * o.priceCents;
      } else worst += ing.packsNeeded * o.regularPriceCents;
    } else worst += ing.packsNeeded * o.priceCents;
  }
  if (r.budgetCents !== null) {
    if (total > r.budgetCents) err(`recipe ${r.id}: total ${total} > budget ${r.budgetCents}`);
    if (worst > r.budgetCents) err(`recipe ${r.id}: total at regular prices ${worst} > budget ${r.budgetCents}`);
  }
  if (r.pantryAssumptions.length === 0) warn(`recipe ${r.id}: no pantry assumptions listed`);
  recipeTotals.push(
    `  ${r.id}: ${fmt(total)} (brez kartice ${fmt(worst)})${r.budgetCents !== null ? ` / proračun ${fmt(r.budgetCents)}` : ""}, ${r.servings} porcije`,
  );
}
for (const kind of ["dinner", "lunch", "breakfast"] as const)
  if (!recipes.some((r) => r.kind === kind)) warn(`no ${kind} recipe`);

// ------------------------------------------------------------- future promos (DEMO MOCK)
const promoLines: string[] = [];
const promoParsed = futurePromoDataSchema.safeParse(rawPromos);
if (!promoParsed.success) {
  for (const issue of promoParsed.error.issues) err(`future-promos schema: ${issue.path.join(".")}: ${issue.message}`);
} else {
  const fp = promoParsed.data;
  if (fp.period.from > fp.period.to) err(`future-promos: period from ${fp.period.from} after to ${fp.period.to}`);
  unique("future promo", fp.promos.map((p) => p.id));
  const offerOfProduct = new Map(offers.map((o) => [o.productId, o]));
  if (!fp.mock) err("future-promos must stay marked as DEMO MOCK");
  for (const p of fp.promos) {
    const o = offerOfProduct.get(p.productId);
    if (!o) {
      err(`future promo ${p.id}: unknown product ${p.productId}`);
      continue;
    }
    if (p.catalogId !== o.catalogId) err(`future promo ${p.id}: catalogId ${p.catalogId} != offer catalogId ${o.catalogId}`);
    if (p.priceCents >= o.priceCents) err(`future promo ${p.id}: price ${p.priceCents} not below current offer price ${o.priceCents}`);
    if (p.validFrom > p.validTo) err(`future promo ${p.id}: validFrom after validTo`);
    if (p.validFrom < fp.period.from || p.validTo > fp.period.to) err(`future promo ${p.id}: dates outside period ${fp.period.from}..${fp.period.to}`);
    if (o.validity.to && p.validFrom <= o.validity.to) err(`future promo ${p.id}: validFrom ${p.validFrom} not after the current offer's validity ${o.validity.to}`);
    if (p.regularPriceCents !== null) {
      if (p.regularPriceCents < p.priceCents) err(`future promo ${p.id}: regular price below promo price`);
      const computed = Math.round(((p.regularPriceCents - p.priceCents) / p.regularPriceCents) * 100);
      if (p.discountPercent !== null && Math.abs(computed - p.discountPercent) > 1)
        err(`future promo ${p.id}: discountPercent ${p.discountPercent} vs computed ${computed}`);
    } else if (p.discountPercent !== null) err(`future promo ${p.id}: discountPercent without regular price`);
  }
  promoLines.push(`Prihodnje akcije (DEMO MOCK, simulirano): ${fp.promos.length}, obdobje ${fp.period.from} – ${fp.period.to}`);
}

// ------------------------------------------------------------- identity + id aliases (CONTRACTS §2)
{
  const hist = histParsed.success ? histParsed.data : { products: [], offers: [] };
  const allProducts = [...products, ...hist.products];
  for (const p of allProducts) {
    const want = identityKeyOf({ brand: p.brand ?? null, name: p.name, descriptor: p.descriptor ?? null, packSize: p.packSize });
    if (p.identityKey !== want) err(`product ${p.id}: identityKey ${p.identityKey} != ${want} (run npx tsx scripts/catalog/normalize-identity.ts)`);
    if (/-p\d+(-|$)/.test(p.identityKey)) err(`product ${p.id}: identityKey carries a page suffix`);
    if (p.brand !== canonicalBrand(p.brand)) err(`product ${p.id}: brand ${JSON.stringify(p.brand)} is not canonical`);
  }
  const allProductIds = new Set(allProducts.map((p) => p.id));
  const allOffers = [...offers, ...hist.offers];
  const allOfferIds = new Set(allOffers.map((o) => o.id));
  for (const id of allOfferIds) if (allProductIds.has(id)) err(`offer id ${id} collides with a product id`);
  const aliases = (rawAliases as { aliases: Record<string, string> }).aliases;
  for (const a of validateAliases(aliases, allProductIds, allOfferIds)) err(`id alias ${a.alias}: ${a.problem}`);
  const resolver = createIdResolver({ productIds: allProductIds, offers: allOffers, aliases });
  const unresolved = [...allProductIds, ...allOfferIds].filter((id) => resolver.resolveProductId(id) === null);
  if (unresolved.length) err(`${unresolved.length} published id(s) do not resolve: ${unresolved.slice(0, 5).join(", ")}`);
  const groups = new Set(allProducts.map((p) => p.identityKey)).size;
  console.log(`Identiteta: ${allProducts.length} izdelkov, ${groups} identityKey, ${Object.keys(aliases).length} aliasov, nerazrešenih id: ${unresolved.length}`);
}

function fmt(c: number) {
  return (c / 100).toFixed(2).replace(".", ",") + " €";
}

report();

function report(): never {
  if (parsed.success) {
    for (const c of data.catalogs) {
      const n = data.offers.filter((o) => o.catalogId === c.id).length;
      console.log(`Katalog: ${c.title} (${c.pages.length}/${c.pageCount} strani, ${c.validFrom} – ${c.validTo}), ponudb: ${n}`);
    }
    console.log(`Izdelki: ${data.products.length}, ponudbe: ${data.offers.length}, umestitve: ${data.placements.length}, recepti: ${data.recipes.length}`);
    const loyalty = data.offers.filter((o) => o.conditions.spPlusRequired).length;
    const explicit = data.offers.filter((o) => o.validity.status === "explicit").length;
    const isNew = data.products.filter((p) => p.isNew);
    console.log(`  s SPAR plus kartico: ${loyalty}, s tiskanim popustom: ${percentOffers}, z izrecno veljavnostjo: ${explicit}`);
    console.log(`  novo: ${isNew.length} (printed_badge: ${isNew.filter((p) => p.newSource === "printed_badge").length}, demo_editorial: ${isNew.filter((p) => p.newSource === "demo_editorial").length})`);
    if (recipeTotals.length) console.log("Recepti:\n" + recipeTotals.join("\n"));
    if (coverageLines.length) console.log("Pokritost:\n" + coverageLines.join("\n"));
    for (const l of promoLines) console.log(l);
  }
  for (const n of notes) console.log(`NOTE  ${n}`);
  for (const w of warnings) console.warn(`WARN  ${w}`);
  for (const e of errors) console.error(`ERROR ${e}`);
  console.log(errors.length ? `\n${errors.length} error(s)` : "\nOK – no errors");
  process.exit(errors.length ? 1 : 0);
}
