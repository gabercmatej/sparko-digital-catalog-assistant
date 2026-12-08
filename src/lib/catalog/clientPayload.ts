/**
 * Server-only: the catalog datasets as the JSON strings served by /api/catalog and /api/catalog/historical, and a content
 * hash used as the cache-busting `?v=` of those URLs (the layout hands the same hash to the client). Memoized per process.
 */
import { createHash } from "node:crypto";
import { data, historical } from "@/lib/catalog";

export type CatalogPayloadKind = "current" | "historical";

type Entry = { body: string; hash: string };
const cache = new Map<CatalogPayloadKind, Entry>();

function entry(kind: CatalogPayloadKind): Entry {
  let e = cache.get(kind);
  if (!e) {
    const body = JSON.stringify(kind === "current" ? data : historical);
    e = { body, hash: createHash("sha256").update(body).digest("hex").slice(0, 12) };
    cache.set(kind, e);
  }
  return e;
}

export function catalogPayload(kind: CatalogPayloadKind): Entry {
  return entry(kind);
}
/** One version string for both datasets (what the layout puts in the URLs). */
export function catalogVersion(): string {
  return `${entry("current").hash}-${entry("historical").hash}`;
}
