/**
 * S7 Lead 4: every name, address and distance here is FICTITIOUS ("Demo trgovina A" ...). The former entries used
 * real Ljubljana addresses, the nearest one being Letališka cesta 26 (SPAR's head office, not a store) at "15 m".
 * Real stores live only in src/data/stores (verified records) behind NEXT_PUBLIC_SPARKO_STORE_FINDER.
 *
 * Mocked "nearest SPAR" data for the demo. No geolocation or store-locator API is called:
 * the user location, store list and distances below are fixed. The shape mirrors what a real
 * store-locator response would provide (id, name, address, coordinates, distance), so this module
 * can later be swapped for an API-backed implementation without touching the UI.
 *
 * `x` / `y` place each store on the symbolic map drawn by NearestStoreCard (0..1, origin top-left).
 * A real implementation would derive them by projecting `lat` / `lng` into the map viewport.
 *
 * Keep this file free of React imports — it may be imported server-side.
 */

export type DemoStore = {
  id: string;
  name: string;
  address: string;
  city: string;
  /** Distance from the (mocked) user location, in metres. */
  distanceM: number;
  /** Position on the symbolic map, 0..1 of map width. */
  x: number;
  /** Position on the symbolic map, 0..1 of map height. */
  y: number;
};

export type DemoUserLocation = {
  x: number;
  y: number;
  label: string;
};

/** Mocked user position on the symbolic map. */
export const DEMO_USER_LOCATION: DemoUserLocation = { x: 0.535, y: 0.653, label: "Primer lokacije" };

export const NEAREST_STORE_ID = "demo-a";

/** Fictitious store list (names, addresses and distances are invented for the illustration). */
export const DEMO_STORES: readonly DemoStore[] = [
  {
    id: "demo-a",
    name: "Demo SPAR A",
    address: "Primerna ulica 1",
    city: "Demo mesto",
    distanceM: 350,
    x: 0.585,
    y: 0.567,
  },
  {
    id: "demo-b",
    name: "Demo SPAR B",
    address: "Primerna ulica 2",
    city: "Demo mesto",
    distanceM: 1300,
    x: 0.825,
    y: 0.893,
  },
  {
    id: "demo-c",
    name: "Demo SPAR C",
    address: "Primerna ulica 3",
    city: "Demo mesto",
    distanceM: 1600,
    x: 0.88,
    y: 0.5,
  },
  {
    id: "demo-d",
    name: "Demo INTERSPAR D",
    address: "Primerna ulica 4",
    city: "Demo mesto",
    distanceM: 2100,
    x: 0.92,
    y: 0.2,
  },
  {
    id: "demo-e",
    name: "Demo SPAR E",
    address: "Primerna ulica 5",
    city: "Demo mesto",
    distanceM: 3400,
    x: 0.262,
    y: 0.17,
  },
  {
    id: "demo-f",
    name: "Demo INTERSPAR F",
    address: "Primerna ulica 6",
    city: "Demo mesto",
    distanceM: 4800,
    x: 0.075,
    y: 0.94,
  },
];

export const NEAREST_STORE_TEXT =
  "To je simuliran prikaz iskalnika najbližje trgovine: lokacija, trgovine in razdalje na zemljevidu so izmišljene. Prave SPAR trgovine in delovne čase najdeš na uradni strani spar.si/trgovine.";

/** All stores, nearest first. */
export function getStoresByDistance(): DemoStore[] {
  return [...DEMO_STORES].sort((a, b) => a.distanceM - b.distanceM);
}

export function getNearestStore(): DemoStore {
  return DEMO_STORES.find((s) => s.id === NEAREST_STORE_ID) ?? getStoresByDistance()[0];
}

/** "15 m", "850 m", "1,2 km" (Slovenian decimal comma). */
export function formatDistance(m: number): string {
  if (m < 1000) return `${Math.round(m)} m`;
  const km = m / 1000;
  const text = km >= 10 ? String(Math.round(km)) : km.toFixed(1).replace(".", ",");
  return `${text} km`;
}

/**
 * The demo never opens navigation to an invented store. Its action button links to the official SPAR store locator
 * instead (a real page, no tracking, no origin sent).
 */
export const DEMO_STORE_LOCATOR_URL = "https://www.spar.si/trgovine";
