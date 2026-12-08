/**
 * Server / test side of the catalog data seed. Selected by the `#catalog-seed` import map in package.json (default
 * condition). The browser condition maps to ./seed.browser.ts instead, so catalog.json and historical.json never enter a
 * client chunk: the browser receives them from the session-gated /api/catalog endpoints (see CatalogGate).
 */
import raw from "@/data/catalog.json";
import historicalRaw from "@/data/historical.json";

export const seedCurrent: unknown = raw;
export const seedHistorical: unknown = historicalRaw;
