/**
 * Store repository public interface (CONTRACTS C3). SERVER-side barrel: it re-exports the preferred-store
 * functions, which use the Upstash auth store. Client components import the pure submodules directly
 * (./repository, ./geo, ./hours, ./navigation, ./geolocation, ./applicability, ./types).
 *
 *   listStores(), getStore(id), nearestStores(point, opts), storeCoverage()
 *   getPreferredStoreId(account) / setPreferredStoreId(account, id | null)   (Lead 3 reads, Lead 4 writes)
 */
export type * from "./types";
export { listStores, getStore, nearestStores, storeCoverage, storeCities, storesInCity, nearestLabel, OFFICIAL_STORE_LOCATOR_URL } from "./repository";
export { haversineMeters, rankStores, formatDistance, type RankedStore, type RankOptions, type StoreFilter } from "./geo";
export { hoursStatus, hoursStatusText, type HoursStatus } from "./hours";
export { googleMapsDirectionsUrl, appleMapsDirectionsUrl } from "./navigation";
export { offerScope, scopeAtStore, OFFER_SCOPE_LABEL, type OfferScope, type StoreMatch } from "./applicability";
export {
  getPreferredStoreId,
  setPreferredStoreId,
  createMemoryPreferenceKv,
  PreferredStoreError,
  type AccountRef,
  type PreferenceKv,
} from "./preferred";
