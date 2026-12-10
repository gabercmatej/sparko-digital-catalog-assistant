/**
 * Single source of truth accessors for the catalog data:
 *  - src/data/catalog.json: the six current catalogs (Home order), their verified products, offers, placement boxes
 *    and recipes (V3.1 indexing, scripts/catalog/v3);
 *  - src/data/historical.json: the earlier SPAR 41/26 / INTERSPAR 14/26 data, ONLY so saved products and old chats
 *    still resolve. Historical records are never listed, searched or recommended, and are never current.
 * Whether an offer is current is decided by its own dates (src/lib/promoCalendar.ts), never here.
 * Isomorphic: safe in server routes, client components and tests.
 */
import { seedCurrent, seedHistorical } from "#catalog-seed";
import type { Catalog, CatalogData, CatalogPage, HistoricalData, LeafletCategory, Offer, Placement, Product, Recipe, Retailer, ViewerCatalog } from "./types";

/*
 * Data source. On the server (route handlers, SSR, tests, scripts) `#catalog-seed` (package.json "imports") resolves to
 * the JSON files and the store is filled below at module load, so every accessor is synchronous. In the browser the
 * `browser` condition maps it to an empty seed, so catalog.json and historical.json never enter a client chunk; the same
 * data arrives through the session-gated /api/catalog endpoints (src/lib/catalog/CatalogGate.tsx -> applyCatalogData)
 * BEFORE any component renders. Exported arrays, maps and sets keep their identity and are refilled in place; the few
 * scalars are live `export let` bindings.
 */
const EMPTY_DATA: CatalogData = { version: 3, catalogs: [], products: [], offers: [], placements: [], recipes: [] } as unknown as CatalogData;
const EMPTY_HISTORICAL: HistoricalData = { version: 1, note: "", catalogs: [], products: [], offers: [], placements: [] } as unknown as HistoricalData;

export let data: CatalogData = EMPTY_DATA;
export let historical: HistoricalData = EMPTY_HISTORICAL;
/** The six current catalogs, Home order (SPAR 44/26 first). */
export const catalogs: Catalog[] = [];
/** The first Home catalog (SPAR 44/26). Pages/placements default to it when no catalog id is given. */
export let primaryCatalog: Catalog = undefined as unknown as Catalog;
/** Alias of `primaryCatalog`, kept for single-catalog call sites ({{issue}} etc.). */
export let catalog: Catalog = primaryCatalog;
/** Earlier catalogs (historical.json), reachable from saved products and the leaflet switcher only. */
export const historicalCatalogs: Catalog[] = [];

const catalogById = new Map<string, Catalog>();
const productById = new Map<string, Product>();
const historicalProductIds = new Set<string>();
const offerById = new Map<string, Offer>();
const offersByProduct = new Map<string, Offer[]>();
let allPlacements: Placement[] = [];
const placementsByOffer = new Map<string, Placement[]>();
const pageKey = (catalogId: string, pdfPageIndex: number) => `${catalogId}#${pdfPageIndex}`;
const pageByKey = new Map<string, CatalogPage>();

/** Products of the six current catalogs (current AND expired offers), editorial order (Home order, page, position). */
export const products: Product[] = [];
export const offers: Offer[] = [];
export const placements: Placement[] = [];
export const recipes: Recipe[] = [];
/** Every product id a saved item may legitimately reference (current dataset + historical). */
const knownIds = new Set<string>();
export const knownProductIds: ReadonlySet<string> = knownIds;

function refill<T>(target: T[], items: readonly T[]): void {
  target.length = 0;
  for (const i of items) target.push(i);
}

let loaded = false;
const loadListeners = new Set<() => void>();
/** True once the current dataset is in the store (always true on the server). */
export function isCatalogLoaded(): boolean {
  return loaded;
}
/** Run `fn` once the catalog is loaded (immediately if it already is). For module-level derived data. */
export function onCatalogLoaded(fn: () => void): void {
  if (loaded) fn();
  else loadListeners.add(fn);
}

function rebuild(): void {
  refill(catalogs, data.catalogs);
  primaryCatalog = catalogs[0];
  catalog = primaryCatalog;
  refill(historicalCatalogs, historical.catalogs);
  catalogById.clear();
  for (const c of [...catalogs, ...historicalCatalogs]) catalogById.set(c.id, c);
  productById.clear();
  for (const p of [...data.products, ...historical.products]) productById.set(p.id, p);
  historicalProductIds.clear();
  for (const p of historical.products) historicalProductIds.add(p.id);
  offerById.clear();
  offersByProduct.clear();
  for (const o of [...data.offers, ...historical.offers]) {
    offerById.set(o.id, o);
    const list = offersByProduct.get(o.productId) ?? [];
    list.push(o);
    offersByProduct.set(o.productId, list);
  }
  allPlacements = [...data.placements, ...historical.placements];
  placementsByOffer.clear();
  for (const pl of allPlacements) {
    const list = placementsByOffer.get(pl.offerId) ?? [];
    list.push(pl);
    placementsByOffer.set(pl.offerId, list);
  }
  pageByKey.clear();
  for (const c of [...catalogs, ...historicalCatalogs]) for (const p of c.pages) pageByKey.set(pageKey(c.id, p.pdfPageIndex), p);
  refill(products, [...data.products].sort((a, b) => a.editorialRank - b.editorialRank || a.id.localeCompare(b.id)));
  refill(offers, data.offers);
  refill(placements, data.placements);
  refill(recipes, data.recipes);
  knownIds.clear();
  for (const id of productById.keys()) knownIds.add(id);
  rebuildViewer();
}

/** Browser only: fill the store with the payload of /api/catalog (current) and /api/catalog/historical. */
export function applyCatalogData(current: unknown, historicalData: unknown): void {
  data = current as CatalogData;
  historical = historicalData as HistoricalData;
  rebuild();
  if (!loaded) {
    loaded = true;
    for (const fn of loadListeners) fn();
    loadListeners.clear();
  }
}

export function getProduct(id: string): Product | undefined {
  return productById.get(id);
}
export function getOffer(id: string): Offer | undefined {
  return offerById.get(id);
}
/** Primary (first listed) offer for a product in this catalog. */
export function getPrimaryOffer(productId: string): Offer | undefined {
  return offersByProduct.get(productId)?.[0];
}
export function getOffersForProduct(productId: string): Offer[] {
  return offersByProduct.get(productId) ?? [];
}
export function getPlacements(offerId: string): Placement[] {
  return placementsByOffer.get(offerId) ?? [];
}
export function getPlacementsForProduct(productId: string): Placement[] {
  return getOffersForProduct(productId).flatMap((o) => getPlacements(o.id));
}
export function getPage(pdfPageIndex: number, catalogId: string = primaryCatalog.id): CatalogPage | undefined {
  return pageByKey.get(pageKey(catalogId, pdfPageIndex));
}
export function getPlacementsOnPage(pdfPageIndex: number, catalogId: string = primaryCatalog.id): Placement[] {
  return allPlacements.filter((p) => p.catalogId === catalogId && p.pdfPageIndex === pdfPageIndex);
}
/** True for products of the earlier (historical) catalogs: shown only as saved items, never as current offers. */
export function isHistoricalProduct(productId: string): boolean {
  return historicalProductIds.has(productId);
}
/** Current-dataset products with the same identity (same product and pack in another catalog), editorial order. */
export function productsWithIdentity(identityKey: string): Product[] {
  return products.filter((p) => p.identityKey === identityKey);
}

// ---------------------------------------------------------------- catalogs & retailers

export function getCatalog(id: string): Catalog | undefined {
  return catalogById.get(id);
}
/** Catalog of the product's primary offer. */
export function catalogForProduct(productId: string): Catalog | undefined {
  const o = getPrimaryOffer(productId);
  return o ? getCatalog(o.catalogId) : undefined;
}
/** SPAR / INTERSPAR / SPAR Online / DESPAR source of a product (from its primary offer's catalog). */
export function retailerOf(productId: string): Retailer | undefined {
  return catalogForProduct(productId)?.retailer;
}
export const RETAILER_LABEL: Record<Retailer, string> = { spar: "SPAR", interspar: "INTERSPAR", "spar-online": "SPAR Online", despar: "DESPAR" };
/** Products of one catalog, editorial order. */
export function productsInCatalog(catalogId: string): Product[] {
  return products.filter((p) => getPrimaryOffer(p.id)?.catalogId === catalogId);
}
/**
 * True only for a "NOVO" badge printed in the leaflet (S9 A4-07). A `demo_editorial` flag is a mock pick and is never
 * presented to users as a printed badge.
 */
export function hasPrintedNewBadge(p: Pick<Product, "isNew" | "newSource">): boolean {
  return p.isNew && p.newSource === "printed_badge";
}
/** Products with a printed "NOVO" badge in the catalog (never a demo pick), editorial order. */
export function newProducts(): Product[] {
  return products.filter(hasPrintedNewBadge);
}
/** Products whose categories include `slug`, editorial order. */
export function productsInCategory(slug: string): Product[] {
  return products.filter((p) => p.categories.includes(slug));
}
export function getRecipe(id: string): Recipe | undefined {
  return data.recipes.find((r) => r.id === id);
}
export function productForOffer(offerId: string): Product | undefined {
  const o = getOffer(offerId);
  return o ? getProduct(o.productId) : undefined;
}

// ---------------------------------------------------------------- formatting

/** 338 -> "3,38 €" */
export function formatPrice(cents: number): string {
  const euros = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return `${euros},${rest} €`;
}
/** 338 -> "3,38 €" for price badges: one run of text, the € the same size and baseline as the digits. */
export function badgePrice(cents: number): string {
  return formatPrice(cents).replace(" ", " ");
}
/** 338 -> { euros: "3", cents: "38" } for catalog-style price blocks. */
export function splitPrice(cents: number): { euros: string; cents: string } {
  return { euros: String(Math.floor(cents / 100)), cents: String(cents % 100).padStart(2, "0") };
}
/** "2026-10-06" -> "6. 10. 2026" (non-breaking spaces, so a date never wraps mid-way). */
export function formatDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}
/** "2026-10-14" -> "14. 10." */
export function formatShortDate(iso: string): string {
  const [, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}.`;
}
/** ("2026-10-07", "2026-10-13") -> "7. 10. – 13. 10. 2026" (year once when both dates share it). */
export function formatPeriod(from: string, to: string): string {
  return from.slice(0, 4) === to.slice(0, 4) ? `${formatShortDate(from)} – ${formatDate(to)}` : `${formatDate(from)} – ${formatDate(to)}`;
}

export const PRICE_UNIT_LABEL: Record<Offer["priceUnit"], string> = {
  pack: "",
  kg: "za kg",
  "100g": "za 100 g",
  kos: "za kos",
};

/** Pack sizes that already say what the price unit says ("1 kg" priced per kg). */
const UNIT_PACK: Partial<Record<Offer["priceUnit"], string>> = { kg: "1 kg", "100g": "100 g", kos: "1 kos" };

/**
 * The price-unit label to show beside a pack size: "za kg" for a 750 g loaf priced per kg, but "" for "1 kg" priced
 * per kg, so a card never reads "1 kg · za kg". The price itself (and every €/kg calculation) is unchanged.
 */
export function unitLabel(packSize: string, priceUnit: Offer["priceUnit"]): string {
  const same = UNIT_PACK[priceUnit];
  if (same && packSize.replace(/\s+/g, " ").trim().toLowerCase() === same) return "";
  return PRICE_UNIT_LABEL[priceUnit];
}

/** Human condition line, e.g. "s SPAR plus kartico · redna cena 1,99 €" or null. */
export function conditionText(o: Offer): string | null {
  const parts: string[] = [];
  if (o.conditions.spPlusRequired) parts.push("s kartico SPAR plus");
  if (o.conditions.couponRequired) parts.push("s kuponom");
  // The data note often restates the SPAR plus condition ("Velja s SPAR plus kartico; natisnjeno tudi »PC 9,59«"): say it once.
  const note = (o.conditions.spPlusRequired ? o.conditions.note?.replace(/^Velja s SPAR plus kartico;?\s*/i, "") : o.conditions.note)?.trim();
  if (note) parts.push(note.charAt(0).toUpperCase() + note.slice(1));
  if (o.discountPercent != null) parts.push(`${o.discountPercent} % ceneje`);
  if (o.regularPriceCents != null) parts.push(`redna cena ${formatPrice(o.regularPriceCents)}`);
  return parts.length ? parts.join(" · ") : null;
}

/** Plain validity statement that never claims the offer is current in a real store. */
export function validityText(o: Offer): string {
  const { status, from, to } = o.validity;
  if (status !== "unknown" && from && to) return `Velja ${formatDate(from)}–${formatDate(to)} (po katalogu)`;
  if (status !== "unknown" && to) return `Velja do ${formatDate(to)} (po katalogu)`;
  if (status !== "unknown" && from) return `Velja od ${formatDate(from)} (po katalogu)`;
  return "Veljavnost v katalogu ni navedena; preveri v letaku";
}

export let DEMO_LABEL = "Demo katalog";

/** Printed store / channel restriction of an offer ("Samo v trgovini DESPAR Koper."), or null. */
export function availabilityText(o: Offer): string | null {
  return o.availability?.restricted ? o.availability.note : null;
}

// ---------------------------------------------------------------- viewer leaflets (Home carousel + /letak)

const toViewer = (c: Catalog, isHistorical: boolean): ViewerCatalog => ({
  id: c.id,
  category: c.retailer,
  title: c.title,
  issueLabel: c.issueLabel,
  validFrom: c.validFrom,
  validTo: c.validTo,
  validityNote: c.validityNote,
  pageRules: c.pageRules,
  availability: c.availability,
  pdfUrl: c.pdfUrl,
  pageCount: c.pageCount,
  cover: c.cover,
  pages: c.pages,
  interactive: allPlacements.some((p) => p.catalogId === c.id),
  homeOrder: isHistorical ? null : c.homeOrder,
  historical: isHistorical,
});

/** The six current catalogs as Home cards, Home order. */
export const homeLeaflets: ViewerCatalog[] = [];
/** Every leaflet the viewer can open: the six current ones, then the historical ones (saved products, old chats). */
export const viewerCatalogs: ViewerCatalog[] = [];
/** What /letak opens without a `katalog` parameter: the first Home leaflet. */
export let defaultLeaflet: ViewerCatalog = undefined as unknown as ViewerCatalog;

const viewerById = new Map<string, ViewerCatalog>();
const viewerPageByKey = pageByKey;

function rebuildViewer(): void {
  refill(homeLeaflets, catalogs.map((c) => toViewer(c, false)).sort((a, b) => (a.homeOrder ?? 0) - (b.homeOrder ?? 0)));
  refill(viewerCatalogs, [...homeLeaflets, ...historicalCatalogs.map((c) => toViewer(c, true))]);
  defaultLeaflet = viewerCatalogs[0];
  viewerById.clear();
  for (const c of viewerCatalogs) viewerById.set(c.id, c);
  if (primaryCatalog) DEMO_LABEL = `Demo katalog · ${formatDate(primaryCatalog.publishedDate)}`;
}

export function getViewerCatalog(id: string): ViewerCatalog | undefined {
  return viewerById.get(id);
}
/** A page of any viewer leaflet (browse-only or interactive). */
export function getViewerPage(pdfPageIndex: number, catalogId: string): CatalogPage | undefined {
  return viewerPageByKey.get(pageKey(catalogId, pdfPageIndex));
}

export const CATEGORY_LABEL: Record<LeafletCategory, string> = {
  spar: "SPAR",
  interspar: "INTERSPAR",
  "spar-online": "SPAR Online",
  despar: "DESPAR",
};
/** The title without the store name the badge beside it already shows: "SPAR katalog 44/26" -> "katalog 44/26". */
export function leafletShortTitle(c: Pick<ViewerCatalog, "title">): string {
  const short = c.title.replace(/^(SPAR Online|INTERSPAR|DESPAR|SPAR)\s+/, "");
  return short.charAt(0).toUpperCase() + short.slice(1);
}

// ---------------------------------------------------------------- links

/** The leaflet of one catalog: /letak?katalog=<id> (the default Home leaflet needs no parameter). */
export function catalogHref(catalogId: string): string {
  return catalogId === defaultLeaflet.id ? "/letak" : `/letak?katalog=${encodeURIComponent(catalogId)}`;
}
/** Deep link to the interactive leaflet at the product's first placement, in the product's own catalog. */
export function leafletHref(productId: string): string {
  const pl = getPlacementsForProduct(productId)[0];
  if (!pl) return "/letak";
  const kat = pl.catalogId === defaultLeaflet.id ? "" : `katalog=${encodeURIComponent(pl.catalogId)}&`;
  return `/letak?${kat}stran=${pl.pdfPageNumber}&izdelek=${encodeURIComponent(productId)}`;
}
export function collectionHref(productId?: string): string {
  return productId ? `/moj-katalog#izdelek-${productId}` : "/moj-katalog";
}

// ---------------------------------------------------------------- recipes

export type RecipeLine = { offer: Offer; product: Product; packs: number; lineCents: number; requiredQuantity: string; conversionNote: string };

/** Whole-pack cost lines; returns null if any ingredient offer is missing or not priced per pack. */
export function recipeLines(recipe: Recipe): RecipeLine[] | null {
  const lines: RecipeLine[] = [];
  for (const ing of recipe.ingredients) {
    const offer = getOffer(ing.offerId);
    const product = offer && getProduct(offer.productId);
    if (!offer || !product || offer.priceUnit !== "pack") return null;
    lines.push({
      offer,
      product,
      packs: ing.packsNeeded,
      lineCents: offer.priceCents * ing.packsNeeded,
      requiredQuantity: ing.requiredQuantity,
      conversionNote: ing.conversionNote,
    });
  }
  return lines;
}
export function recipeTotalCents(recipe: Recipe): number | null {
  const lines = recipeLines(recipe);
  return lines ? lines.reduce((s, l) => s + l.lineCents, 0) : null;
}

/**
 * Totals for whole packs. `withCard` uses catalog prices (incl. SPAR plus prices);
 * `withoutCard` substitutes the verified regular price for card-only offers, or is null
 * when a needed regular price is unknown (never guessed). `needsCard` tells whether any line
 * depends on SPAR plus / coupon.
 */
export function recipeTotals(recipe: Recipe): { withCard: number; withoutCard: number | null; needsCard: boolean } | null {
  const lines = recipeLines(recipe);
  if (!lines) return null;
  let withCard = 0;
  let withoutCard: number | null = 0;
  let needsCard = false;
  for (const l of lines) {
    withCard += l.lineCents;
    const conditional = l.offer.conditions.spPlusRequired || l.offer.conditions.couponRequired;
    if (conditional) {
      needsCard = true;
      withoutCard = withoutCard == null || l.offer.regularPriceCents == null ? null : withoutCard + l.offer.regularPriceCents * l.packs;
    } else if (withoutCard != null) {
      withoutCard += l.lineCents;
    }
  }
  return { withCard, withoutCard, needsCard };
}

// Server, tests and scripts: fill the store synchronously from the bundled JSON. The browser seed is null.
if (seedCurrent && seedHistorical) {
  data = seedCurrent as CatalogData;
  historical = seedHistorical as HistoricalData;
  rebuild();
  loaded = true;
}
