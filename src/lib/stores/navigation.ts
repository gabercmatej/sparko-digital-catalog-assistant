/**
 * Navigation links without any paid Maps API. No origin is ever sent: the maps app uses the device's own
 * location, and SPARko never transmits the user's position. Pure, client-safe.
 */
import { isValidPoint } from "./geo";
import type { StoreRecord } from "./types";

type NavTarget = Pick<StoreRecord, "lat" | "lng" | "street" | "postalCode" | "city" | "name">;

const coord = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** Destination as "LAT,LNG" when verified coordinates exist, else a full postal address query. */
export function destinationQuery(t: NavTarget): string | null {
  const p = { lat: t.lat ?? NaN, lng: t.lng ?? NaN };
  if (isValidPoint(p)) return `${coord(p.lat)},${coord(p.lng)}`;
  const street = t.street?.trim();
  const city = t.city?.trim();
  if (!street || !city) return null;
  return [street, [t.postalCode?.trim(), city].filter(Boolean).join(" "), "Slovenija"].join(", ");
}

/** https://www.google.com/maps/dir/?api=1&destination=… (Google Maps URLs, free, no key). */
export function googleMapsDirectionsUrl(t: NavTarget): string | null {
  const q = destinationQuery(t);
  return q ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q).replace(/%2C/g, ",")}` : null;
}

/** Apple Maps directions (opens Apple Maps on iOS/macOS, a web page elsewhere). */
export function appleMapsDirectionsUrl(t: NavTarget): string | null {
  const q = destinationQuery(t);
  return q ? `https://maps.apple.com/?daddr=${encodeURIComponent(q).replace(/%2C/g, ",")}` : null;
}

/** Generic `geo:` URI (Android picks any installed maps app). Coordinates only. */
export function geoUri(t: NavTarget): string | null {
  const p = { lat: t.lat ?? NaN, lng: t.lng ?? NaN };
  if (!isValidPoint(p)) return null;
  const c = `${coord(p.lat)},${coord(p.lng)}`;
  // encodeURIComponent leaves ( ) unescaped; they would break the label syntax.
  const label = encodeURIComponent(t.name).replace(/\(/g, "%28").replace(/\)/g, "%29");
  return `geo:${c}?q=${c}(${label})`;
}

/** True when the link targets an address (less precise than coordinates); the UI says so. */
export function navigatesByAddress(t: NavTarget): boolean {
  return !isValidPoint({ lat: t.lat ?? NaN, lng: t.lng ?? NaN });
}
