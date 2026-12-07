/**
 * Chat V2 catalog repository (B2).
 *
 * The single deterministic source of identity, offers, validity and placements for the V2 tools. Today it is
 * backed by src/data/catalog.json (+ historical.json, only so saved ids still resolve); the interface is
 * async-friendly (`MaybePromise`) so a PostgreSQL implementation can replace it without touching the tools,
 * while the JSON implementation answers synchronously (in-memory fast path).
 *
 * Validity rules (never relaxed):
 *  - `asOf` is an explicit ISO date (YYYY-MM-DD, Europe/Ljubljana) supplied by the caller. It is never clamped to a
 *    catalog window and there is no fallback to "today" or to another date.
 *  - An offer's window is resolved by `resolveWindow` (CONTRACTS §1, src/lib/offerPhase.ts): its own complete printed
 *    validity, else the printed page rule of its first placement page (reading order), else the catalog's general
 *    validity. Never guessed, never extended.
 *  - status: asOf < from → "upcoming"; asOf > to → "expired"; otherwise "current" (both ends inclusive, so the
 *    valid_to day itself is still current and the next day is not).
 *  - Historical catalogs (historical.json) are never listed or searched; their offers are expired by date anyway.
 */
import raw from "@/data/catalog.json";
import historicalRaw from "@/data/historical.json";
import { printedStatus, resolveWindow } from "@/lib/offerPhase";
import type { Catalog, CatalogData, HistoricalData, Offer, Placement, Product, Retailer } from "@/lib/types";

export type MaybePromise<T> = T | Promise<T>;

export type OfferStatus = "current" | "upcoming" | "expired";

export type OfferWindow = { from: string; to: string };

/** An offer resolved against one asOf date. */
export type OfferView = {
  offer: Offer;
  product: Product;
  catalog: Catalog;
  window: OfferWindow;
  status: OfferStatus;
  /** True for offers of historical.json catalogs. */
  historical: boolean;
};

export type ActiveOfferFilters = {
  /** Store format (banner) of the catalog. */
  banner?: Retailer | null;
  /** Category slug, e.g. "sir" (matches any of the product's categories). */
  category?: string | null;
  catalogId?: string | null;
  /** Default true. False drops offers with a store / channel restriction (availability.restricted). */
  includeRestricted?: boolean;
};

/** Publication (catalog) metadata exposed to tools. */
export type PublicationMeta = {
  id: string;
  banner: Retailer;
  title: string;
  issueLabel: string;
  validFrom: string;
  validTo: string;
  validityNote: string | null;
  availability: string | null;
  pdfUrl: string;
  pageCount: number;
  homeOrder: number | null;
  historical: boolean;
};

export interface CatalogRepository {
  /** Current (non-historical) products, catalog order. */
  listProducts(): MaybePromise<readonly Product[]>;
  getProduct(productId: string): MaybePromise<Product | null>;
  getOffer(offerId: string): MaybePromise<Offer | null>;
  /** Every offer of the product (any status), resolved against asOf. */
  getOffersForProduct(productId: string, asOf: string): MaybePromise<OfferView[]>;
  /** Offers whose window contains asOf, after filters. Not deduplicated (see dedupeByIdentity). */
  activeOffers(asOf: string, filters?: ActiveOfferFilters): MaybePromise<OfferView[]>;
  /** Products sharing one catalog-independent identity. */
  identityGroup(identityKey: string): MaybePromise<Product[]>;
  getPublication(catalogId: string): MaybePromise<PublicationMeta | null>;
  listPublications(): MaybePromise<PublicationMeta[]>;
  /** Placement boxes of one offer (PDF page, printed label, bbox). */
  getPlacements(offerId: string): MaybePromise<Placement[]>;
  /** Earliest non-historical publication whose window starts after asOf, or null. */
  nextUpcomingPublication(asOf: string): MaybePromise<PublicationMeta | null>;
  /** Current product categories (slug → product count). */
  categories(): MaybePromise<Map<string, number>>;
}

// ---------------------------------------------------------------- date helpers

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict YYYY-MM-DD check (real calendar date). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function assertAsOf(asOf: string): void {
  if (!isIsoDate(asOf)) throw new RangeError(`asOf must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(asOf)}`);
}

/** Status of a window on asOf; ends inclusive. Thin wrapper over the shared `printedStatus` (CONTRACTS §1). */
export function windowStatus(window: OfferWindow, asOf: string): OfferStatus {
  assertAsOf(asOf);
  return printedStatus(window, asOf);
}

// ---------------------------------------------------------------- identity dedupe

/**
 * One view per identityKey. Preference: current before upcoming before expired, unrestricted, cheaper, earlier
 * Home order, then id (stable). Keeps the input order of the winners' first occurrence.
 */
export function dedupeByIdentity(views: readonly OfferView[]): OfferView[] {
  const best = new Map<string, OfferView>();
  const order: string[] = [];
  for (const v of views) {
    const key = v.product.identityKey;
    const prev = best.get(key);
    if (!prev) {
      best.set(key, v);
      order.push(key);
    } else if (preferView(v, prev) < 0) {
      best.set(key, v);
    }
  }
  return order.map((k) => best.get(k)!);
}

const STATUS_RANK: Record<OfferStatus, number> = { current: 0, upcoming: 1, expired: 2 };

/** Negative when a is preferred over b. */
export function preferView(a: OfferView, b: OfferView): number {
  return (
    STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    Number(a.offer.availability.restricted) - Number(b.offer.availability.restricted) ||
    a.offer.priceCents - b.offer.priceCents ||
    (a.catalog.homeOrder ?? 999) - (b.catalog.homeOrder ?? 999) ||
    (a.offer.id < b.offer.id ? -1 : a.offer.id > b.offer.id ? 1 : 0)
  );
}

// ---------------------------------------------------------------- JSON implementation

export type CatalogSource = {
  catalogs: Catalog[];
  products: Product[];
  offers: Offer[];
  placements: Placement[];
};

export class JsonCatalogRepository implements CatalogRepository {
  private readonly current: CatalogSource;
  private readonly historicalCatalogIds: Set<string>;
  private readonly catalogById = new Map<string, Catalog>();
  private readonly productById = new Map<string, Product>();
  private readonly offerById = new Map<string, Offer>();
  private readonly offersByProduct = new Map<string, Offer[]>();
  private readonly placementsByOffer = new Map<string, Placement[]>();
  private readonly productsByIdentity = new Map<string, Product[]>();
  private readonly windowByOffer = new Map<string, OfferWindow>();
  private readonly currentOfferIds: Set<string>;
  private categoryCounts: Map<string, number> | null = null;

  constructor(current: CatalogSource, historical?: CatalogSource | null) {
    this.current = current;
    this.historicalCatalogIds = new Set((historical?.catalogs ?? []).map((c) => c.id));
    this.currentOfferIds = new Set(current.offers.map((o) => o.id));
    const all: CatalogSource[] = historical ? [current, historical] : [current];
    for (const src of all) {
      for (const c of src.catalogs) this.catalogById.set(c.id, c);
      for (const p of src.products) this.productById.set(p.id, p);
      for (const o of src.offers) {
        this.offerById.set(o.id, o);
        const list = this.offersByProduct.get(o.productId) ?? [];
        list.push(o);
        this.offersByProduct.set(o.productId, list);
      }
      for (const pl of src.placements) {
        const list = this.placementsByOffer.get(pl.offerId) ?? [];
        list.push(pl);
        this.placementsByOffer.set(pl.offerId, list);
      }
    }
    for (const p of current.products) {
      const list = this.productsByIdentity.get(p.identityKey) ?? [];
      list.push(p);
      this.productsByIdentity.set(p.identityKey, list);
    }
    for (const o of this.offerById.values()) {
      const w = this.computeWindow(o);
      if (w) this.windowByOffer.set(o.id, w);
    }
  }

  /** Offer window (CONTRACTS §1 `resolveWindow`): offer dates, else the first placement's page rule, else the catalog. */
  private computeWindow(o: Offer): OfferWindow | null {
    const catalog = this.catalogById.get(o.catalogId);
    const first = [...(this.placementsByOffer.get(o.id) ?? [])].sort(
      (a, b) => a.pdfPageIndex - b.pdfPageIndex || a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x || a.id.localeCompare(b.id),
    )[0];
    const w = resolveWindow({
      offer: { from: o.validity.from, to: o.validity.to },
      pdfPage: first?.pdfPageNumber ?? null,
      pageRules: catalog?.pageRules ?? null,
      catalog: catalog ? { validFrom: catalog.validFrom, validTo: catalog.validTo } : null,
    });
    return w ? { from: w.from, to: w.to } : null;
  }

  offerWindow(offerId: string): OfferWindow | null {
    return this.windowByOffer.get(offerId) ?? null;
  }

  private view(o: Offer, asOf: string): OfferView | null {
    const product = this.productById.get(o.productId);
    const catalog = this.catalogById.get(o.catalogId);
    const window = this.windowByOffer.get(o.id);
    if (!product || !catalog || !window) return null;
    return { offer: o, product, catalog, window, status: windowStatus(window, asOf), historical: this.historicalCatalogIds.has(catalog.id) };
  }

  listProducts(): readonly Product[] {
    return this.current.products;
  }

  getProduct(productId: string): Product | null {
    return this.productById.get(productId) ?? null;
  }

  getOffer(offerId: string): Offer | null {
    return this.offerById.get(offerId) ?? null;
  }

  getOffersForProduct(productId: string, asOf: string): OfferView[] {
    assertAsOf(asOf);
    const out: OfferView[] = [];
    for (const o of this.offersByProduct.get(productId) ?? []) {
      const v = this.view(o, asOf);
      if (v) out.push(v);
    }
    return out.sort(preferView);
  }

  /**
   * Unfiltered active views per asOf. The source data is fixed at construction, so the list for a date never changes;
   * a search turn asks for it several times (catalog mode, empty check, envelope). Small bound: a few dates per process.
   */
  private readonly activeByDate = new Map<string, readonly OfferView[]>();

  private activeUnfiltered(asOf: string): readonly OfferView[] {
    let list = this.activeByDate.get(asOf);
    if (list) return list;
    const out: OfferView[] = [];
    for (const o of this.current.offers) {
      if (!this.currentOfferIds.has(o.id)) continue;
      const window = this.windowByOffer.get(o.id);
      if (!window || asOf < window.from || asOf > window.to) continue;
      const v = this.view(o, asOf);
      if (v) out.push(v);
    }
    list = out;
    if (this.activeByDate.size >= 8) this.activeByDate.delete(this.activeByDate.keys().next().value!);
    this.activeByDate.set(asOf, list);
    return list;
  }

  activeOffers(asOf: string, filters: ActiveOfferFilters = {}): OfferView[] {
    assertAsOf(asOf);
    const out: OfferView[] = [];
    for (const v of this.activeUnfiltered(asOf)) {
      if (filters.banner && v.catalog.retailer !== filters.banner) continue;
      if (filters.catalogId && v.catalog.id !== filters.catalogId) continue;
      if (filters.category && !v.product.categories.includes(filters.category)) continue;
      if (filters.includeRestricted === false && v.offer.availability.restricted) continue;
      out.push(v);
    }
    return out;
  }

  identityGroup(identityKey: string): Product[] {
    return [...(this.productsByIdentity.get(identityKey) ?? [])];
  }

  private meta(c: Catalog): PublicationMeta {
    return {
      id: c.id,
      banner: c.retailer,
      title: c.title,
      issueLabel: c.issueLabel,
      validFrom: c.validFrom,
      validTo: c.validTo,
      validityNote: c.validityNote,
      availability: c.availability,
      pdfUrl: c.pdfUrl,
      pageCount: c.pageCount,
      homeOrder: c.homeOrder,
      historical: this.historicalCatalogIds.has(c.id),
    };
  }

  getPublication(catalogId: string): PublicationMeta | null {
    const c = this.catalogById.get(catalogId);
    return c ? this.meta(c) : null;
  }

  listPublications(): PublicationMeta[] {
    return this.current.catalogs.map((c) => this.meta(c));
  }

  getPlacements(offerId: string): Placement[] {
    return [...(this.placementsByOffer.get(offerId) ?? [])].sort((a, b) => a.pdfPageNumber - b.pdfPageNumber);
  }

  nextUpcomingPublication(asOf: string): PublicationMeta | null {
    assertAsOf(asOf);
    const next = this.current.catalogs
      .filter((c) => c.validFrom > asOf)
      .sort((a, b) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : (a.homeOrder ?? 999) - (b.homeOrder ?? 999)))[0];
    return next ? this.meta(next) : null;
  }

  categories(): Map<string, number> {
    if (!this.categoryCounts) {
      const m = new Map<string, number>();
      for (const p of this.current.products) for (const c of p.categories) m.set(c, (m.get(c) ?? 0) + 1);
      this.categoryCounts = m;
    }
    return this.categoryCounts;
  }
}

let defaultRepo: JsonCatalogRepository | null = null;

/** Process-wide repository over src/data/catalog.json (+ historical.json for id resolution only). */
export function getCatalogRepository(): JsonCatalogRepository {
  if (!defaultRepo) {
    const data = raw as unknown as CatalogData;
    const hist = historicalRaw as unknown as HistoricalData;
    defaultRepo = new JsonCatalogRepository(
      { catalogs: data.catalogs, products: data.products, offers: data.offers, placements: data.placements },
      { catalogs: hist.catalogs, products: hist.products, offers: hist.offers, placements: hist.placements },
    );
  }
  return defaultRepo;
}

// ---------------------------------------------------------------- catalog mode (current / archive)

/** Catalog mode of one asOf date (see contracts.ts CatalogMode / ArchiveWindow). */
export type CatalogModeInfo = {
  mode: "current" | "archive";
  /** Archive mode only: the most recent expired catalogs the answer may draw on. */
  archive: { validFrom: string; validTo: string; catalogIds: string[] } | null;
};

const modeCache = new WeakMap<object, Map<string, CatalogModeInfo>>();

/**
 * Mode of `asOf`:
 *  - "current" when at least one (non-historical) offer is valid on asOf, or when nothing has expired yet
 *    (before the first catalog: there is no archive to fall back to);
 *  - "archive" when nothing is valid on asOf but catalogs have expired. The archive set is the latest edition of
 *    each store format: an expired catalog is superseded when a later expired catalog of the same banner starts
 *    after it ended. The window spans the archive set (earliest start, latest end).
 */
export async function resolveCatalogMode(repo: CatalogRepository, asOf: string): Promise<CatalogModeInfo> {
  assertAsOf(asOf);
  let cache = modeCache.get(repo);
  if (!cache) modeCache.set(repo, (cache = new Map()));
  const hit = cache.get(asOf);
  if (hit) return hit;
  let info: CatalogModeInfo = { mode: "current", archive: null };
  if ((await repo.activeOffers(asOf)).length === 0) {
    const latest = latestExpiredWindow(await repo.listPublications(), asOf);
    if (latest) info = { mode: "archive", archive: latest };
  }
  cache.set(asOf, info);
  return info;
}

/** Expired views, most recently ended first (then the usual preference). */
export function recentFirst(a: OfferView, b: OfferView): number {
  return (a.window.to < b.window.to ? 1 : a.window.to > b.window.to ? -1 : 0) || preferView(a, b);
}

const archivePoolCache = new WeakMap<object, Map<string, OfferView[]>>();

/**
 * Offers of the archive set of `asOf` (status "expired"), after the same filters as activeOffers. Empty unless asOf
 * is in archive mode, or `force` asks for the latest archive anyway (current mode: the catalogs that ended most
 * recently per store format). Built from the CatalogRepository interface only; cached per repo + asOf.
 */
export async function archiveOffers(repo: CatalogRepository, asOf: string, filters: ActiveOfferFilters = {}, force = false): Promise<OfferView[]> {
  const ids = await archiveCatalogIds(repo, asOf, force);
  if (!ids.length) return [];
  let cache = archivePoolCache.get(repo);
  if (!cache) archivePoolCache.set(repo, (cache = new Map()));
  const key = `${asOf}|${ids.join(",")}`;
  let pool = cache.get(key);
  if (!pool) {
    const wanted = new Set(ids);
    pool = [];
    for (const p of await repo.listProducts()) {
      for (const v of await repo.getOffersForProduct(p.id, asOf)) {
        if (v.status === "expired" && !v.historical && wanted.has(v.catalog.id)) pool.push(v);
      }
    }
    cache.set(key, pool);
  }
  return pool.filter(
    (v) =>
      (!filters.banner || v.catalog.retailer === filters.banner) &&
      (!filters.catalogId || v.catalog.id === filters.catalogId) &&
      (!filters.category || v.product.categories.includes(filters.category)) &&
      (filters.includeRestricted !== false || !v.offer.availability.restricted),
  );
}

/** Archive-set catalog ids of asOf (archive mode), or with `force` the latest expired edition per banner in any mode. */
export async function archiveCatalogIds(repo: CatalogRepository, asOf: string, force = false): Promise<string[]> {
  const mode = await resolveCatalogMode(repo, asOf);
  if (mode.archive) return mode.archive.catalogIds;
  if (!force) return [];
  return latestExpiredWindow(await repo.listPublications(), asOf)?.catalogIds ?? [];
}

/** Latest expired edition per banner (non-historical) and their combined window, or null when nothing has expired. */
export function latestExpiredWindow(pubs: readonly PublicationMeta[], asOf: string): { validFrom: string; validTo: string; catalogIds: string[] } | null {
  const expired = pubs.filter((p) => !p.historical && p.validTo < asOf);
  const latest = expired.filter((c) => !expired.some((d) => d.id !== c.id && d.banner === c.banner && d.validFrom > c.validTo));
  if (!latest.length) return null;
  return {
    validFrom: latest.map((c) => c.validFrom).sort()[0],
    validTo: latest.map((c) => c.validTo).sort().at(-1)!,
    catalogIds: latest.map((c) => c.id).sort(),
  };
}
