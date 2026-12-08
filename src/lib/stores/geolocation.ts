/**
 * Browser geolocation as an explicit, pure state machine. Location is requested ONLY from a user action
 * (`REQUEST` event dispatched by a button), never on load; the position lives in component memory only and is
 * never persisted or sent to the server. Client-safe.
 */
import { isInSloveniaBox, isValidPoint } from "./geo";
import type { GeoPoint } from "./types";

/** Above this reported accuracy (typical for desktop Wi-Fi/IP positioning) the result is flagged as approximate. */
export const INACCURATE_ACCURACY_M = 1000;
/** After this long without an answer the UI shows "še iščem…" and offers manual selection. */
export const SLOW_AFTER_MS = 5000;
export const GEO_OPTIONS: PositionOptions = { enableHighAccuracy: false, timeout: 15_000, maximumAge: 300_000 };

export type GeoState =
  | { status: "idle" }
  | { status: "requesting"; requestId: number; slow: boolean }
  | { status: "success"; point: GeoPoint; accuracyM: number | null; inaccurate: boolean; outsideSlovenia: boolean }
  | { status: "denied" }
  | { status: "unavailable" }
  | { status: "timeout" }
  | { status: "unsupported" }
  | { status: "insecure" };

export type GeoEvent =
  | { type: "REQUEST"; requestId: number; supported: boolean; secure: boolean }
  | { type: "SLOW"; requestId: number }
  | { type: "POSITION"; requestId: number; lat: number; lng: number; accuracy: number | null }
  | { type: "ERROR"; requestId: number; code: number }
  | { type: "RESET" };

export const initialGeoState: GeoState = { status: "idle" };

/** GeolocationPositionError codes: 1 PERMISSION_DENIED, 2 POSITION_UNAVAILABLE, 3 TIMEOUT. */
export function geoReducer(state: GeoState, ev: GeoEvent): GeoState {
  switch (ev.type) {
    case "RESET":
      return initialGeoState;
    case "REQUEST":
      if (state.status === "requesting") return state; // no double prompts
      if (!ev.secure) return { status: "insecure" };
      if (!ev.supported) return { status: "unsupported" };
      return { status: "requesting", requestId: ev.requestId, slow: false };
    case "SLOW":
      return state.status === "requesting" && state.requestId === ev.requestId ? { ...state, slow: true } : state;
    case "POSITION": {
      // Late answers from an abandoned request are ignored.
      if (state.status !== "requesting" || state.requestId !== ev.requestId) return state;
      const point = { lat: ev.lat, lng: ev.lng };
      if (!isValidPoint(point)) return { status: "unavailable" };
      const accuracyM = ev.accuracy != null && Number.isFinite(ev.accuracy) && ev.accuracy >= 0 ? ev.accuracy : null;
      return {
        status: "success",
        point,
        accuracyM,
        inaccurate: accuracyM === null || accuracyM > INACCURATE_ACCURACY_M,
        outsideSlovenia: !isInSloveniaBox(point),
      };
    }
    case "ERROR":
      if (state.status !== "requesting" || state.requestId !== ev.requestId) return state;
      return ev.code === 1 ? { status: "denied" } : ev.code === 3 ? { status: "timeout" } : { status: "unavailable" };
  }
}

/** Slovenian user-facing message for non-success states (null = nothing to say). */
export function geoMessage(s: GeoState): string | null {
  switch (s.status) {
    case "requesting":
      return s.slow ? "Še iščem vašo lokacijo … Trgovino lahko izberete tudi ročno." : "Iščem vašo lokacijo …";
    case "denied":
      return "Dostop do lokacije ni dovoljen. Dovoljenje lahko spremenite v nastavitvah brskalnika ali trgovino izberete ročno.";
    case "unavailable":
      return "Lokacije ni bilo mogoče določiti. Izberite kraj ročno.";
    case "timeout":
      return "Določanje lokacije je trajalo predolgo. Poskusite znova ali izberite kraj ročno.";
    case "unsupported":
      return "Ta brskalnik ne podpira določanja lokacije. Izberite kraj ročno.";
    case "insecure":
      return "Lokacija je na voljo samo prek varne povezave (https). Izberite kraj ročno.";
    case "success":
      if (s.outsideSlovenia) return "Vaša lokacija je zunaj Slovenije; razdalje so zato zelo velike.";
      if (s.inaccurate) return "Lokacija je približna (npr. na računalniku), zato so razdalje lahko netočne.";
      return null;
    default:
      return null;
  }
}

/**
 * Starts one browser request and feeds the reducer. Call ONLY from a click/tap handler.
 * Returns a cancel function (stops the SLOW timer; a late answer is ignored by requestId).
 */
export function requestBrowserPosition(dispatch: (e: GeoEvent) => void, requestId: number, env: { geolocation?: Geolocation; secure: boolean }): () => void {
  dispatch({ type: "REQUEST", requestId, supported: !!env.geolocation, secure: env.secure });
  if (!env.secure || !env.geolocation) return () => {};
  const slow = setTimeout(() => dispatch({ type: "SLOW", requestId }), SLOW_AFTER_MS);
  env.geolocation.getCurrentPosition(
    (pos) => {
      clearTimeout(slow);
      dispatch({ type: "POSITION", requestId, lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy });
    },
    (err) => {
      clearTimeout(slow);
      dispatch({ type: "ERROR", requestId, code: err.code });
    },
    GEO_OPTIONS,
  );
  return () => clearTimeout(slow);
}
