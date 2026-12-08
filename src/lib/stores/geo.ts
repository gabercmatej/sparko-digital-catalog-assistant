/**
 * Straight-line (great-circle) distance and ranking. No travel time, no routing: the UI must label results
 * as "zračna razdalja". Pure, client-safe.
 */
import type { GeoPoint, StoreFormat, StoreRecord, StoreService } from "./types";

/** IUGG mean Earth radius in metres. */
export const EARTH_RADIUS_M = 6_371_008.8;

const rad = (deg: number) => (deg * Math.PI) / 180;

export function isValidPoint(p: Partial<GeoPoint> | null | undefined): p is GeoPoint {
  return (
    !!p &&
    typeof p.lat === "number" &&
    typeof p.lng === "number" &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng) &&
    Math.abs(p.lat) <= 90 &&
    Math.abs(p.lng) <= 180
  );
}

/** Haversine distance in metres. */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Generous bounding box of Slovenia (sanity check for imported coordinates and for "you are abroad"). */
export const SLOVENIA_BBOX = { minLat: 45.40, maxLat: 46.90, minLng: 13.35, maxLng: 16.62 } as const;

export function isInSloveniaBox(p: GeoPoint): boolean {
  return (
    p.lat >= SLOVENIA_BBOX.minLat && p.lat <= SLOVENIA_BBOX.maxLat && p.lng >= SLOVENIA_BBOX.minLng && p.lng <= SLOVENIA_BBOX.maxLng
  );
}

export function storePoint(s: Pick<StoreRecord, "lat" | "lng">): GeoPoint | null {
  const p = { lat: s.lat ?? NaN, lng: s.lng ?? NaN };
  return isValidPoint(p) ? p : null;
}

export type StoreFilter = { formats?: readonly StoreFormat[]; services?: readonly StoreService[] };

/** Format filter = any of; service filter = all of. A store with UNKNOWN services never matches a service filter. */
export function matchesFilter(s: StoreRecord, f: StoreFilter | undefined): boolean {
  if (!s.active) return false;
  if (f?.formats?.length && !f.formats.includes(s.format)) return false;
  if (f?.services?.length) {
    if (!s.services) return false;
    if (!f.services.every((x) => s.services!.includes(x))) return false;
  }
  return true;
}

export type RankedStore = { store: StoreRecord; distanceM: number };
export type RankOptions = StoreFilter & { limit?: number; maxDistanceM?: number };

/** Active stores with verified coordinates, nearest first (ties broken by storeId for determinism). */
export function rankStores(point: GeoPoint, stores: readonly StoreRecord[], opts: RankOptions = {}): RankedStore[] {
  if (!isValidPoint(point)) return [];
  const out: RankedStore[] = [];
  for (const store of stores) {
    if (!matchesFilter(store, opts)) continue;
    const sp = storePoint(store);
    if (!sp) continue;
    const distanceM = haversineMeters(point, sp);
    if (opts.maxDistanceM != null && distanceM > opts.maxDistanceM) continue;
    out.push({ store, distanceM });
  }
  out.sort((a, b) => a.distanceM - b.distanceM || a.store.storeId.localeCompare(b.store.storeId));
  return opts.limit != null ? out.slice(0, Math.max(0, opts.limit)) : out;
}

const KM = new Intl.NumberFormat("sl-SI", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const KM0 = new Intl.NumberFormat("sl-SI", { maximumFractionDigits: 0 });

/** "350 m", "1,2 km", "37 km" (Slovenian decimal comma). Straight-line only. */
export function formatDistance(m: number): string {
  if (!Number.isFinite(m) || m < 0) return "";
  const r10 = Math.round(m / 10) * 10;
  if (r10 < 1000) return `${Math.max(10, r10)} m`;
  if (Math.round(m / 100) < 100) return `${KM.format(m / 1000)} km`;
  return `${KM0.format(m / 1000)} km`;
}
