/**
 * Builds the next dataset from a base version + one normalised extraction run (+ optional retirement of live
 * catalogs). Pure apart from reading image headers under public/. Existing rows are never edited, except:
 * a retired catalog's rows MOVE (same ids) from catalog.json to historical.json, and live homeOrder is renumbered.
 */
import path from "node:path";
import { buildKnowledge } from "../../catalog/build-knowledge";
import { fold, identityKeyOf, matchConfidence, mintProductIds } from "../../../src/lib/catalog/identity";
import { isIsoDate, resolveWindow } from "../../../src/lib/offerPhase";
import type { Catalog, CatalogPage, Offer, PageRule, Placement, Product, Retailer } from "../../../src/lib/types";
import { todayIso, webpSize } from "./fsutil";
import { assetFile, publicDir } from "./paths";
import { type Candidate, cleanText, type ExtractionRun, type Normalised } from "./records";
import type { Loaded, SourcesFile } from "./types";

export type AssembleOptions = {
  root: string;
  /** Live catalog ids to retire (moved to historical.json with homeOrder null). */
  retire?: string[];
  /** Home position of the new catalog (1 = first); default last. */
  homeOrder?: number;
  today?: string;
  /** Public-like directories searched before `<root>/public` for image sizes (a run's staged assets). */
  assetRoots?: string[];
};

export type IdentityReport = { exact: { newId: string; existingId: string }[]; probable: { newId: string; existingId: string }[] };
export type Assembled = {
  dataset: Loaded;
  catalogId: string;
  newProductIds: string[];
  identity: IdentityReport;
  retired: string[];
  /** Which extraction group each new product came from (for packshot staging and review). */
  sources: { productId: string; groupId: string; pdfPageIndex: number }[];
};

const pad = (n: number) => String(n).padStart(2, "0");
/** Value of a §3 catalogMeta entry: either a bare value or a `{ value, evidence }` field. */
const metaValue = (meta: Record<string, unknown> | undefined, key: string): unknown => {
  const v = meta?.[key];
  return v && typeof v === "object" && !Array.isArray(v) && "value" in v ? (v as { value: unknown }).value : v;
};
const metaEvidence = (meta: Record<string, unknown> | undefined, key: string): string | null => {
  const v = meta?.[key] as { evidence?: { text?: string }[] } | undefined;
  const t = v?.evidence?.map((e) => e.text ?? "").filter(Boolean).join(" ");
  return cleanText(t, 400);
};

export function retailerOf(catalogId: string): Retailer {
  if (catalogId.startsWith("spar-online")) return "spar-online";
  if (catalogId.startsWith("interspar")) return "interspar";
  if (catalogId.startsWith("despar")) return "despar";
  return "spar"; // spar-*, mega-spar-*, specialitete-*
}

export function issueLabelOf(catalogId: string): string {
  const m = /-(\d{4})$/.exec(catalogId);
  if (!m) return catalogId;
  return /^20\d\d$/.test(m[1]) ? m[1] : `${m[1].slice(0, 2)}/${m[1].slice(2)}`;
}

const RETAILER_TITLE: Record<Retailer, string> = { spar: "SPAR", interspar: "INTERSPAR", "spar-online": "SPAR Online", despar: "DESPAR" };

function pageRulesOf(meta: Record<string, unknown> | undefined): PageRule[] {
  const raw = metaValue(meta, "pageRules");
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => (r && typeof r === "object" && "value" in r ? (r as { value: unknown }).value : r) as Partial<PageRule>)
    .filter((r): r is PageRule => Array.isArray(r?.pdfPages) && r.pdfPages.every((n) => Number.isInteger(n) && n > 0) && isIsoDate(r.from) && isIsoDate(r.to))
    .map((r) => ({ pdfPages: r.pdfPages, printedLabels: Array.isArray(r.printedLabels) ? r.printedLabels.map((l) => cleanText(l, 10)) : r.pdfPages.map(() => null), from: r.from, to: r.to }));
}

/** Catalog row for a new run. Throws when the printed validity is not known (never guessed). */
export function catalogFromRun(root: string, run: ExtractionRun, candidates: Candidate[], homeOrder: number, assetRoots?: string[]): Catalog {
  const meta = run.catalogMeta;
  const validFrom = metaValue(meta, "validFrom");
  const validTo = metaValue(meta, "validTo");
  if (!isIsoDate(validFrom) || !isIsoDate(validTo)) throw new Error(`run ${run.catalogId}: catalogMeta.validFrom/validTo missing; the printed validity is required (never guessed)`);
  const id = run.catalogId;
  const retailer = retailerOf(id);
  // catalogMeta is untrusted PDF text: single-line, control characters removed, length-capped
  const issueLabel = cleanText(metaValue(meta, "issueLabel"), 20) ?? issueLabelOf(id);
  const title = cleanText(metaValue(meta, "title"), 80) ?? `${RETAILER_TITLE[retailer]} katalog ${issueLabel}`;
  const roots = [...(assetRoots ?? []), publicDir(root)];
  const image = (src: string) => ({ src, ...(webpSize(assetFile(roots, src)) ?? { width: 720, height: 977 }) });
  const labels = new Map<number, string | null>();
  for (const c of candidates) if (c.printedPageLabel && !labels.has(c.pdfPageIndex)) labels.set(c.pdfPageIndex, c.printedPageLabel);
  const pages: CatalogPage[] = Array.from({ length: run.pages }, (_, i) => ({
    pdfPageIndex: i,
    pdfPageNumber: i + 1,
    printedPageLabel: labels.get(i) ?? null,
    image: image(`/catalog/${id}/pages/page-${pad(i + 1)}.webp`),
    thumb: image(`/catalog/${id}/thumbs/page-${pad(i + 1)}.webp`),
    theme: null,
  }));
  const str = (k: string) => cleanText(metaValue(meta, k), 200);
  return {
    id,
    retailer,
    title,
    issueLabel,
    publishedDate: validFrom,
    validFrom,
    validTo,
    validityNote: str("validityNote"),
    pageRules: pageRulesOf(meta),
    availability: str("availability"),
    homeOrder,
    sourceFile: run.sourceFile,
    pdfUrl: `/catalog/${id}/katalog.pdf`,
    pageCount: run.pages,
    cover: image(`/catalog/${id}/cover.webp`),
    pages,
  };
}

/**
 * Honest provenance: an offer the extractor accepted on its own is marked as such; only a reviewer's accept decision
 * makes it human-checked. (The post-assembly audit sign-off is recorded in datasets/audit/, not in the version.)
 */
export function provenanceOf(c: Pick<Candidate, "humanAccepted" | "overridden">): string {
  if (c.humanAccepted) return "reviewer-accepted";
  return c.overridden ? "auto-accepted (not human-checked) + reviewer field correction" : "auto-accepted (not human-checked)";
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Moves a live catalog (and its rows and audit-trail entries) to historical. Refuses when live data depends on it. */
function retireCatalog(d: Loaded, id: string): void {
  const cat = d.catalog.catalogs.find((c) => c.id === id);
  if (!cat) throw new Error(`--retire ${id}: not a live catalog`);
  const offers = d.catalog.offers.filter((o) => o.catalogId === id);
  const offerIds = new Set(offers.map((o) => o.id));
  const productIds = new Set(offers.map((o) => o.productId));
  const shared = d.catalog.offers.filter((o) => o.catalogId !== id && productIds.has(o.productId));
  if (shared.length) throw new Error(`--retire ${id}: ${shared.length} product(s) also have offers in other live catalogs`);
  const recipes = d.catalog.recipes.filter((r) => r.ingredients.some((i) => offerIds.has(i.offerId)));
  const promos = d.futurePromos.promos.filter((p) => p.catalogId === id || productIds.has(p.productId));
  if (recipes.length || promos.length) throw new Error(`--retire ${id}: ${recipes.length} recipe(s) and ${promos.length} future promo(s) depend on it; nothing is removed silently`);
  d.catalog.catalogs = d.catalog.catalogs.filter((c) => c.id !== id);
  d.historical.catalogs.push({ ...cat, homeOrder: null });
  d.historical.products.push(...d.catalog.products.filter((p) => productIds.has(p.id)));
  d.catalog.products = d.catalog.products.filter((p) => !productIds.has(p.id));
  d.historical.offers.push(...offers);
  d.catalog.offers = d.catalog.offers.filter((o) => !offerIds.has(o.id));
  d.historical.placements.push(...d.catalog.placements.filter((p) => offerIds.has(p.offerId)));
  d.catalog.placements = d.catalog.placements.filter((p) => !offerIds.has(p.offerId));
  const move = <K extends keyof SourcesFile>(k: K, keys: Iterable<string>) => {
    const from = d.sources[k] as Record<string, unknown>;
    const to = d.historicalSources[k] as Record<string, unknown>;
    for (const key of keys) if (key in from) {
      to[key] = from[key];
      delete from[key];
    }
  };
  move("offers", offerIds);
  move("products", productIds);
  move("pages", [id]);
  move("excluded", [id]);
}

/** The next dataset: base + new catalog from `norm` (+ retirements). Throws on anything that would need a guess. */
export function assemble(base: Loaded, run: ExtractionRun, norm: Normalised, opts: AssembleOptions): Assembled {
  const d = clone(base);
  const today = opts.today ?? todayIso();
  const catalogId = run.catalogId;
  const allCatalogIds = [...d.catalog.catalogs, ...d.historical.catalogs].map((c) => c.id);
  if (allCatalogIds.includes(catalogId)) throw new Error(`catalog ${catalogId} is already in the dataset; a published catalog is never re-imported over itself`);
  if (!norm.candidates.length) throw new Error(`run ${catalogId}: no accepted priced offer; nothing to assemble`);

  const retired: string[] = [];
  for (const id of opts.retire ?? []) {
    retireCatalog(d, id);
    retired.push(id);
  }

  // Home order: insert at the requested position, keep the others' relative order, renumber 1..n.
  const live = [...d.catalog.catalogs].sort((a, b) => (a.homeOrder ?? 99) - (b.homeOrder ?? 99));
  const at = Math.min(Math.max(1, opts.homeOrder ?? live.length + 1), live.length + 1);
  const cat = catalogFromRun(opts.root, run, norm.candidates, at, opts.assetRoots);
  live.splice(at - 1, 0, cat);
  d.catalog.catalogs = live.map((c, i) => (c.homeOrder === i + 1 ? c : { ...c, homeOrder: i + 1 }));

  // Identity + ids (reading order; never re-mints a taken id).
  const cands = [...norm.candidates].sort((a, b) => a.pdfPageIndex - b.pdfPageIndex || a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x || a.groupId.localeCompare(b.groupId));
  const keys = cands.map((c) => identityKeyOf({ brand: c.brand, name: c.name, descriptor: c.descriptor, packSize: c.packSize }));
  const taken = new Set<string>([
    ...d.catalog.products.map((p) => p.id),
    ...d.historical.products.map((p) => p.id),
    ...[...d.catalog.offers, ...d.historical.offers].map((o) => o.id.replace(/^offer-/, "")),
    ...Object.keys(d.aliases.aliases),
  ]);
  const ids = mintProductIds(
    cands.map((c, i) => ({ catalogId, identityKey: keys[i], page: c.pdfPageIndex, y: c.bbox.y, x: c.bbox.x })),
    taken,
  );

  const existing = [...d.catalog.products, ...d.historical.products];
  const byKey = new Map<string, string>();
  for (const p of existing) if (!byKey.has(p.identityKey)) byKey.set(p.identityKey, p.id);
  const identity: IdentityReport = { exact: [], probable: [] };
  const roots = [...(opts.assetRoots ?? []), publicDir(opts.root)];
  d.sources.pages[catalogId] = {};
  d.sources.excluded[catalogId] = norm.nonPriced.map((n) => ({ page: n.page, text: n.text, reason: `promocija brez cene izdelka (${n.kind})` }));

  cands.forEach((c, i) => {
    const pid = ids[i];
    const key = keys[i];
    const same = byKey.get(key);
    if (same) identity.exact.push({ newId: pid, existingId: same });
    else {
      const prob = existing.find((p) => matchConfidence({ brand: c.brand, name: c.name, descriptor: c.descriptor, packSize: c.packSize }, p) === "probable");
      if (prob) identity.probable.push({ newId: pid, existingId: prob.id });
    }
    const imgSrc = `/products/${pid}.webp`;
    const lower = c.name.toLowerCase();
    const aliases = [...new Set([lower, fold(c.name), ...(c.brand ? [fold(`${c.brand} ${c.name}`)] : [])])].filter(Boolean);
    const product: Product = {
      id: pid,
      identityKey: key,
      name: c.name,
      brand: c.brand,
      line: null,
      descriptor: c.descriptor,
      packSize: c.packSize,
      quantity: c.quantity,
      categories: [c.category],
      aliases,
      // A-04: new data always carries an image state. Unknown until measured or reviewed => needs_review (a PDF run
      // replaces it with the staged image's measured class in stageImages; `images apply` sets the reviewed state).
      image: { src: imgSrc, ...(webpSize(assetFile(roots, imgSrc)) ?? { width: 400, height: 400 }), quality: "needs_review" },
      theme: null,
      editorialRank: i + 1,
      isNew: false,
      newSource: null,
    };
    const explicit = !!(c.validFrom && c.validTo);
    const win = explicit
      ? { from: c.validFrom!, to: c.validTo! }
      : resolveWindow({ offer: { from: null, to: null }, pdfPage: c.pdfPageIndex + 1, pageRules: cat.pageRules, catalog: { validFrom: cat.validFrom, validTo: cat.validTo } });
    const scope = c.storeScope ?? cat.availability;
    const offer: Offer = {
      id: `offer-${pid}`,
      productId: pid,
      catalogId,
      priceCents: c.priceCents,
      priceUnit: "pack",
      priceKind: c.priceKind,
      regularPriceCents: c.regularPriceCents,
      discountPercent: c.discountPercent,
      unitPrice: c.unitPrice,
      conditions: { spPlusRequired: c.spPlusRequired, couponRequired: c.couponRequired, note: c.conditionNote },
      validity: { status: explicit ? "explicit" : "catalog_default", from: win?.from ?? cat.validFrom, to: win?.to ?? cat.validTo },
      availability: { restricted: !!scope, note: scope },
      verification: { status: "verified", checkedOn: today, method: provenanceOf(c) },
    };
    const placement: Placement = {
      id: `pl-${pid}-p${pad(c.pdfPageIndex + 1)}`,
      offerId: offer.id,
      catalogId,
      pdfPageIndex: c.pdfPageIndex,
      pdfPageNumber: c.pdfPageIndex + 1,
      printedPageLabel: c.printedPageLabel,
      bbox: c.bbox,
    };
    d.catalog.products.push(product);
    d.catalog.offers.push(offer);
    d.catalog.placements.push(placement);
    d.sources.offers[offer.id] = {
      sourceQuote: c.sourceQuote,
      validityEvidence: explicit ? `Datum ponudbe natisnjen pri izdelku (${c.validFrom} – ${c.validTo})` : metaEvidence(run.catalogMeta, "validFrom") ?? `Splošna veljavnost kataloga ${cat.issueLabel}`,
      verificationMethod: `extract:${c.pipelineVersion}; ${provenanceOf(c)} (${run.sourceFile}, PDF page ${c.pdfPageIndex + 1}, group ${c.groupId})`,
      verificationNotes: null,
    };
    d.sources.products[pid] = { imageProvenance: null };
    const pageKey = String(c.pdfPageIndex + 1);
    const pg = d.sources.pages[catalogId][pageKey] ?? { theme: null, offersOnPage: 0, notes: null };
    d.sources.pages[catalogId][pageKey] = { ...pg, offersOnPage: (pg.offersOnPage ?? 0) + 1 };
  });

  d.knowledge = buildKnowledge(d.catalog, d.historical, d.sources, d.historicalSources) as Loaded["knowledge"];
  return { dataset: d, catalogId, newProductIds: ids, identity, retired, sources: cands.map((c, i) => ({ productId: ids[i], groupId: c.groupId, pdfPageIndex: c.pdfPageIndex })) };
}
