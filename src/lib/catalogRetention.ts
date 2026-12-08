/**
 * Runtime of the temporary client-testing catalog retention policy (config: src/config/catalogRetention.ts).
 * Pure, client-safe, `now` injectable. The ONLY place that decides:
 *  - which catalogs are user-facing (listed on Home, in the viewer switcher, searched, recommended, used by chat);
 *  - which offers belong to the shopping view (`isOfferShoppable`), and in which phase they are (`offerPhase`);
 *  - whether the one discreet retention notice is due (`retentionNotice`).
 * Printed validity is never changed: `isOfferCurrent` (promoCalendar) still means "valid on the real date".
 *
 * Policy ACTIVE = config enabled, not switched off by env, and at least one retained id exists in catalog.json.
 * Inactive = normal behaviour: every catalog.json catalog is user-facing, only current offers are shoppable.
 */
import { CATALOG_RETENTION, type CatalogRetentionConfig } from "@/config/catalogRetention";
import { catalogs, getCatalog, offers, onCatalogLoaded } from "./catalog";
import { isPhaseListable, isPhasePriceable, phaseOf, phaseRank, type OfferPhase } from "./offerPhase";
import { offerWindow, referenceDate } from "./promoCalendar";
import type { Catalog, Offer } from "./types";

export { phaseRank, type OfferPhase };

const OFF = new Set(["off", "0", "false", "no"]);
const catalogIdSet = new Set<string>();
onCatalogLoaded(() => {
  for (const c of catalogs) catalogIdSet.add(c.id);
});

/** The configured policy (the config object itself; tests may pass their own to the helpers that take one). */
export function retentionConfig(): CatalogRetentionConfig {
  return CATALOG_RETENTION;
}

function envOff(): boolean {
  return OFF.has((process.env.NEXT_PUBLIC_SPARKO_CATALOG_RETENTION ?? "").trim().toLowerCase());
}

/** True when the policy applies to the loaded dataset (enabled, not env-disabled, and some retained id exists). */
export function isRetentionActive(cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return cfg.enabled && !envOff() && cfg.retainedCatalogIds.some((id) => catalogIdSet.has(id));
}

/** True when the catalog is retained by the ACTIVE policy. */
export function isRetained(catalogId: string, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return isRetentionActive(cfg) && cfg.retainedCatalogIds.includes(catalogId) && catalogIdSet.has(catalogId);
}

/** True when the catalog may be listed/searched/recommended: retained ones while active, else every catalog.json catalog. */
export function isUserFacingCatalog(catalogId: string, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return isRetentionActive(cfg) ? isRetained(catalogId, cfg) : catalogIdSet.has(catalogId);
}

/** User-facing catalogs, catalog.json (Home) order. */
export function userFacingCatalogs(cfg: CatalogRetentionConfig = CATALOG_RETENTION): Catalog[] {
  return catalogs.filter((c) => isUserFacingCatalog(c.id, cfg));
}

/** Phase of an offer on the reference date. Expired offers of a retained catalog are `expired-retained`. */
export function offerPhase(o: Offer, now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): OfferPhase {
  return phaseOf(offerWindow(o), referenceDate(now), isRetained(o.catalogId, cfg));
}

/**
 * True when the offer may be shown at all (status labels for saved items, old chats): a user-facing catalog AND a
 * listable phase (offerPhase.isPhaseListable: current, expired-retained, or upcoming labelled "Velja od …").
 * The priced shopping view (Home grid, search, discounts, recommendations, meals, budget, V1 candidates) uses
 * isOfferPriceable instead. S6 d-3: the shopping view used to admit upcoming offers of retained catalogs while the
 * chat pool excluded them; now neither prices an upcoming offer, so UI and chat agree.
 */
export function isOfferShoppable(o: Offer, now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  if (!getCatalog(o.catalogId) || !isUserFacingCatalog(o.catalogId, cfg)) return false;
  return isPhaseListable(offerPhase(o, now, cfg));
}

/**
 * True when the offer's price may enter a total (offerPhase.isPhasePriceable): a user-facing catalog and current or
 * expired-retained. Upcoming offers are listed ("Velja od …") but never priced (S6 d-3).
 */
export function isOfferPriceable(o: Offer, now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  if (!getCatalog(o.catalogId) || !isUserFacingCatalog(o.catalogId, cfg)) return false;
  return isPhasePriceable(offerPhase(o, now, cfg));
}

/** True when the shopping view is non-empty on the reference date. */
export function hasShoppableOffers(now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return offers.some((o) => isOfferShoppable(o, now, cfg));
}

/** True when at least one user-facing offer is current (printed validity) on the reference date. S6 d-1/d-2 copy. */
export function hasCurrentOffers(now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return offers.some((o) => !!getCatalog(o.catalogId) && isUserFacingCatalog(o.catalogId, cfg) && offerPhase(o, now, cfg) === "current");
}

/**
 * The discreet retention notice, or null. Due when the policy is active and at least one shoppable offer is past
 * its printed validity (i.e. the app is showing expired catalog prices because of the policy). Show it ONCE
 * (one banner near the catalog list; in chat at most once per conversation).
 */
export function retentionNotice(now?: Date, cfg: CatalogRetentionConfig = CATALOG_RETENTION): string | null {
  if (!isRetentionActive(cfg)) return null;
  return offers.some((o) => isRetained(o.catalogId, cfg) && offerPhase(o, now, cfg) === "expired-retained") ? cfg.notice : null;
}

/**
 * Viewer catalog switcher lists. `current`: user-facing catalogs (Home order). `earlier`: policy inactive → historical
 * and other non-user-facing ones (normal behaviour); policy active → ONLY the catalog that is open right now if it is
 * not user-facing (reached by an old link or a saved product), so no other pre-retention catalog is ever listed.
 */
export function pickerCatalogs<C extends { id: string; historical?: boolean }>(
  all: readonly C[],
  openId: string,
  cfg: CatalogRetentionConfig = CATALOG_RETENTION,
): { current: C[]; earlier: C[] } {
  const current = all.filter((c) => !c.historical && isUserFacingCatalog(c.id, cfg));
  const rest = all.filter((c) => c.historical || !isUserFacingCatalog(c.id, cfg));
  return { current, earlier: isRetentionActive(cfg) ? rest.filter((c) => c.id === openId) : rest };
}
