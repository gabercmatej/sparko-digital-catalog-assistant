/**
 * Chat V2 adapter of the client-testing catalog retention policy. The policy itself (which catalogs are retained, the
 * notice text, on / off) lives ONLY in `@/lib/catalogRetention` (config: `@/config/catalogRetention`); this file holds
 * no catalog ids or dates of its own.
 *
 * While the policy is active:
 *  - Chat sees only user-facing catalogs (old catalog.json catalogs and historical.json never appear);
 *  - an expired offer of a retained catalog stays usable in any mode (search, compare, budgets, basket), with
 *    status "expired" (so it is marked `archived` and cited with its catalog + printed validity, never as current);
 *  - archive mode (nothing valid today) draws on every retained catalog, not only the latest edition per banner;
 *  - the retention notice replaces the dated archive notice and is shown at most once per conversation.
 * Inactive (disabled, env off, or a dataset without the retained ids): every helper falls back to the repository's
 * own behaviour, unchanged.
 */
import { catalogForProduct, catalogs, getOffer, isHistoricalProduct } from "@/lib/catalog";
import {
  archiveCatalogIds,
  archiveOffers,
  resolveCatalogMode,
  type ActiveOfferFilters,
  type CatalogModeInfo,
  type CatalogRepository,
  type OfferView,
  type PublicationMeta,
} from "@/lib/catalog/repository";
import { isRetained, isRetentionActive, isUserFacingCatalog, retentionNotice } from "@/lib/catalogRetention";
import { offerWindow } from "@/lib/promoCalendar";

const catalogJsonIds = new Set(catalogs.map((c) => c.id));

/** True when the retention policy applies (central module decides). */
export function retentionOn(): boolean {
  return isRetentionActive();
}

/**
 * May Chat show this catalog? Policy off: every non-historical catalog. On: user-facing (retained) catalog.json
 * catalogs; ids unknown to catalog.json (test fixture repositories) are left alone.
 */
export function chatFacingCatalog(catalogId: string, historical = false): boolean {
  if (historical) return false;
  return !retentionOn() || !catalogJsonIds.has(catalogId) || isUserFacingCatalog(catalogId);
}

/** A product is chat-facing when its catalog (that of its primary offer) is; unknown products (fixtures) pass. */
function chatFacingProduct(p: { id: string }): boolean {
  if (isHistoricalProduct(p.id)) return false;
  const c = catalogForProduct(p.id);
  return !c || chatFacingCatalog(c.id);
}

/**
 * Chat-facing products of one source list, memoised by the source array's identity. The search caches (ranker index,
 * brand lexicon, spelling vocabulary) are WeakMaps keyed by the products array: a fresh filtered array per call
 * rebuilt all of them on every search (p95 ~95 ms instead of ~15 ms). The filter only depends on static catalog data
 * and the retention policy, which is fixed while this wrapper exists (it is only created while the policy is on).
 */
const chatProductsCache = new WeakMap<readonly { id: string }[], readonly { id: string }[]>();
function chatFacingProducts<T extends { id: string }>(source: readonly T[]): readonly T[] {
  let hit = chatProductsCache.get(source) as readonly T[] | undefined;
  if (!hit) {
    hit = source.filter(chatFacingProduct);
    chatProductsCache.set(source, hit);
  }
  return hit;
}

const wrapped = new WeakMap<CatalogRepository, CatalogRepository>();
const wrappers = new WeakSet<CatalogRepository>();

/**
 * The repository Chat uses: offers, publications and the next catalog limited to chat-facing catalogs. Identity when
 * the policy is off (so existing behaviour and caches are untouched). Lookups by id stay unfiltered.
 */
export function chatRepository(repo: CatalogRepository): CatalogRepository {
  if (!retentionOn() || wrappers.has(repo)) return repo;
  const hit = wrapped.get(repo);
  if (hit) return hit;
  // Per-catalog decision, memoised: the policy is fixed while this wrapper is in use, and chatFacingCatalog reads the
  // environment on every call (several times per view; thousands of views per activeOffers call).
  const decided = new Map<string, boolean>();
  const chatFacing = (v: OfferView) => {
    const key = v.historical ? `h:${v.catalog.id}` : v.catalog.id;
    let d = decided.get(key);
    if (d === undefined) decided.set(key, (d = chatFacingCatalog(v.catalog.id, v.historical)));
    return d;
  };
  const view: CatalogRepository = {
    listProducts: async () => chatFacingProducts(await repo.listProducts()),
    getProduct: (id) => repo.getProduct(id),
    getOffer: (id) => repo.getOffer(id),
    getOffersForProduct: async (id, asOf) => (await repo.getOffersForProduct(id, asOf)).filter(chatFacing),
    activeOffers: async (asOf, filters) => (await repo.activeOffers(asOf, filters)).filter(chatFacing),
    identityGroup: async (key) => (await repo.identityGroup(key)).filter(chatFacingProduct),
    getPublication: (id) => repo.getPublication(id),
    listPublications: async () => (await repo.listPublications()).filter((p) => chatFacingCatalog(p.id, p.historical)),
    nextUpcomingPublication: async (asOf) => {
      const next = await repo.nextUpcomingPublication(asOf);
      if (!next || chatFacingCatalog(next.id, next.historical)) return next;
      // The repository's next one is hidden: the earliest chat-facing publication that starts later, if any.
      return (await repo.listPublications())
        .filter((p) => chatFacingCatalog(p.id, p.historical) && p.validFrom > asOf)
        .sort((a, b) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0))[0] ?? null;
    },
    getPlacements: (id) => repo.getPlacements(id),
    categories: () => repo.categories(),
  };
  wrapped.set(repo, view);
  wrappers.add(view);
  return view;
}

/** Retained publications that have started by asOf (their expired offers are the retention archive). */
function retainedStarted(pubs: readonly PublicationMeta[], asOf: string): PublicationMeta[] {
  return pubs.filter((p) => !p.historical && isRetained(p.id) && p.validFrom <= asOf);
}

/**
 * Catalog mode for Chat. Policy off: the repository's. On: "current" while any chat-facing offer is valid on asOf;
 * otherwise "archive" over EVERY retained catalog that has started (window = their printed general validity span),
 * so spar-4826 is not dropped as "superseded" by a later edition of the same banner.
 */
export async function chatCatalogMode(repo: CatalogRepository, asOf: string): Promise<CatalogModeInfo> {
  if (!retentionOn()) return resolveCatalogMode(repo, asOf);
  const chat = chatRepository(repo);
  if ((await chat.activeOffers(asOf)).length > 0) return { mode: "current", archive: null };
  const pubs = retainedStarted(await chat.listPublications(), asOf);
  if (!pubs.length) return resolveCatalogMode(chat, asOf);
  return {
    mode: "archive",
    archive: {
      validFrom: pubs.map((p) => p.validFrom).sort()[0],
      validTo: pubs.map((p) => p.validTo).sort().at(-1)!,
      catalogIds: pubs.map((p) => p.id).sort(),
    },
  };
}

/**
 * Catalogs whose expired offers Chat may use on asOf. Policy on: every retained catalog that has started, in ANY mode.
 * Policy off: the repository's archive set (archive mode, or with `force` the latest expired editions).
 */
export async function chatArchiveIds(repo: CatalogRepository, asOf: string, force = false): Promise<string[]> {
  if (!retentionOn()) return archiveCatalogIds(repo, asOf, force);
  return retainedStarted(await chatRepository(repo).listPublications(), asOf).map((p) => p.id).sort();
}

const poolCache = new WeakMap<CatalogRepository, Map<string, OfferView[]>>();

/** Expired offers of `chatArchiveIds` (status "expired"), after the activeOffers filters. */
export async function chatArchivePool(repo: CatalogRepository, asOf: string, filters: ActiveOfferFilters = {}, force = false): Promise<OfferView[]> {
  if (!retentionOn()) return archiveOffers(repo, asOf, filters, force);
  const ids = await chatArchiveIds(repo, asOf);
  if (!ids.length) return [];
  let cache = poolCache.get(repo);
  if (!cache) poolCache.set(repo, (cache = new Map()));
  const key = `${asOf}|${ids.join(",")}`;
  let pool = cache.get(key);
  if (!pool) {
    const chat = chatRepository(repo);
    const wanted = new Set(ids);
    pool = [];
    for (const p of await chat.listProducts()) {
      for (const v of await chat.getOffersForProduct(p.id, asOf)) if (v.status === "expired" && wanted.has(v.catalog.id)) pool.push(v);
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

/** Ledger check (sync, catalog.json data): an offer of a retained catalog whose printed validity ended before asOf. */
export function retainedExpiredOffer(offerId: string, asOf: string): boolean {
  if (!retentionOn()) return false;
  const o = getOffer(offerId);
  const w = o ? offerWindow(o) : null;
  return !!o && !!w && w.to < asOf && isRetained(o.catalogId);
}

/** The retention notice due on `now` (null when the policy is off or nothing retained has expired yet). */
export function chatRetentionNotice(now: Date): string | null {
  return retentionNotice(now);
}
