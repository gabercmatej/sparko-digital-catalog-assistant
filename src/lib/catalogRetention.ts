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
import { catalogs, getCatalog, offers } from "./catalog";
import { offerWindow, referenceDate } from "./promoCalendar";
import type { Catalog, Offer } from "./types";

export type OfferPhase = "upcoming" | "current" | "expired-retained" | "expired";

const OFF = new Set(["off", "0", "false", "no"]);
const catalogIdSet = new Set(catalogs.map((c) => c.id));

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
export function offerPhase(o: Offer, now: Date = new Date(), cfg: CatalogRetentionConfig = CATALOG_RETENTION): OfferPhase {
  const w = offerWindow(o);
  const ref = referenceDate(now);
  if (w && ref < w.from) return "upcoming";
  if (w && ref <= w.to) return "current";
  return isRetained(o.catalogId, cfg) ? "expired-retained" : "expired";
}

/**
 * True when the offer belongs to the shopping view (Home grid, categories, search, discounts, recommendations,
 * chat candidates): a user-facing catalog AND either valid today or retained (expired-retained / upcoming).
 */
export function isOfferShoppable(o: Offer, now: Date = new Date(), cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  if (!getCatalog(o.catalogId) || !isUserFacingCatalog(o.catalogId, cfg)) return false;
  const phase = offerPhase(o, now, cfg);
  return phase === "current" || isRetained(o.catalogId, cfg);
}

/** Preference when one article has several shoppable offers: current, then expired-retained, then upcoming. */
export function phaseRank(phase: OfferPhase): number {
  return phase === "current" ? 0 : phase === "expired-retained" ? 1 : phase === "upcoming" ? 2 : 3;
}

/** True when the shopping view is non-empty on the reference date. */
export function hasShoppableOffers(now: Date = new Date(), cfg: CatalogRetentionConfig = CATALOG_RETENTION): boolean {
  return offers.some((o) => isOfferShoppable(o, now, cfg));
}

/**
 * The discreet retention notice, or null. Due when the policy is active and at least one shoppable offer is past
 * its printed validity (i.e. the app is showing expired catalog prices because of the policy). Show it ONCE
 * (one banner near the catalog list; in chat at most once per conversation).
 */
export function retentionNotice(now: Date = new Date(), cfg: CatalogRetentionConfig = CATALOG_RETENTION): string | null {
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
