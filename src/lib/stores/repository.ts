/**
 * Read-only store repository over src/data/stores/stores.json (verified records only). Client-safe.
 * The bundled dataset is deliberately NOT the full SPAR directory; `storeCoverage()` says so and the UI must show it.
 */
// Relative import on purpose: unit tests alias "@/data/*" to a pinned historical dataset that has no stores.
import raw from "../../data/stores/stores.json";
import { rankStores, storePoint, type RankOptions, type RankedStore } from "./geo";
import { validateStoreRecords } from "./schema";
import type { GeoPoint, StoreCoverage, StoreRecord } from "./types";

export const OFFICIAL_STORE_LOCATOR_URL = "https://www.spar.si/trgovine";

type Dataset = { datasetVersion: string; complete: boolean; officialLocatorUrl: string; stores: unknown[] };
const dataset = raw as Dataset;

// Shape-validated at load; invalid records are dropped (fail closed), the data test reports them.
const STORES: readonly StoreRecord[] = Object.freeze(validateStoreRecords(dataset.stores, { today: "9999-12-31" }).records);
const BY_ID = new Map(STORES.map((s) => [s.storeId, s]));

export function listStores(opts: { includeInactive?: boolean } = {}): StoreRecord[] {
  return STORES.filter((s) => opts.includeInactive || s.active);
}

export function getStore(id: string | null | undefined): StoreRecord | null {
  return (id && BY_ID.get(id)) || null;
}

/** Nearest ACTIVE stores with verified coordinates. Straight-line distance only. */
export function nearestStores(point: GeoPoint, opts: RankOptions = {}): RankedStore[] {
  return rankStores(point, STORES, opts);
}

/** Towns present in the verified data, for manual selection (no invented town coordinates). */
export function storeCities(): string[] {
  return [...new Set(listStores().map((s) => s.city))].sort((a, b) => a.localeCompare(b, "sl"));
}

export function storesInCity(city: string): StoreRecord[] {
  return listStores()
    .filter((s) => s.city === city)
    .sort((a, b) => a.name.localeCompare(b.name, "sl"));
}

export function storeCoverage(): StoreCoverage {
  const active = listStores();
  const complete = dataset.complete === true;
  return {
    complete,
    disclosure: complete
      ? "Seznam trgovin SPAR Slovenija."
      : `Prikazujemo samo ${active.length} ročno ${active.length === 1 ? "preverjeno lokacijo" : "preverjenih lokacij"}; to ni celoten seznam trgovin SPAR. Vse trgovine in delovni časi so na uradni strani spar.si/trgovine.`,
    officialLocatorUrl: dataset.officialLocatorUrl || OFFICIAL_STORE_LOCATOR_URL,
    total: active.length,
    withCoordinates: active.filter((s) => storePoint(s)).length,
    withHours: active.filter((s) => s.hours?.regular).length,
    datasetVersion: dataset.datasetVersion,
  };
}

/** For "Najbližji SPAR" copy: "najbližja med znanimi preverjenimi lokacijami" unless the directory is complete. */
export function nearestLabel(): string {
  return storeCoverage().complete ? "Najbližja trgovina" : "Najbližja med znanimi preverjenimi lokacijami";
}
