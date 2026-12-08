import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isInSloveniaBox } from "@/lib/stores/geo";
import { listStores, storeCoverage } from "@/lib/stores/repository";
import { validateStoreRecords } from "@/lib/stores/schema";

const dataset = JSON.parse(readFileSync(path.join(process.cwd(), "src/data/stores/stores.json"), "utf8")) as { complete: boolean; stores: Record<string, unknown>[] };
const today = (() => {
  vi.useRealTimers();
  return new Date().toISOString().slice(0, 10);
})();

describe("bundled store dataset", () => {
  it("validates with no errors", () => {
    const r = validateStoreRecords(dataset.stores, { today });
    expect(r.errors).toEqual([]);
    expect(r.records).toHaveLength(dataset.stores.length);
  });
  it("every record has a source ref and a verification date", () => {
    for (const r of validateStoreRecords(dataset.stores, { today }).records) {
      expect(r.source.ref.length, r.storeId).toBeGreaterThan(2);
      expect(r.verifiedAt, r.storeId).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
  it("coordinates, when present, are inside Slovenia", () => {
    for (const r of listStores({ includeInactive: true })) {
      if (r.lat !== null || r.lng !== null) {
        expect(r.lat, r.storeId).not.toBeNull();
        expect(r.lng, r.storeId).not.toBeNull();
        expect(isInSloveniaBox({ lat: r.lat!, lng: r.lng! }), r.storeId).toBe(true);
      }
    }
  });
  it("is disclosed as incomplete", () => {
    const c = storeCoverage();
    expect(dataset.complete).toBe(false);
    expect(c.complete).toBe(false);
    expect(c.disclosure.length).toBeGreaterThan(0);
    expect(c.disclosure).toContain("ni celoten seznam");
    expect(c.officialLocatorUrl).toMatch(/^https:\/\//);
  });
  it("does not list SPAR HQ (Letališka cesta 26) as a store", () => {
    for (const r of listStores({ includeInactive: true })) {
      expect(`${r.name} ${r.street}`, r.storeId).not.toMatch(/Letali[šs]ka\s+cesta\s+26/i);
    }
  });
  it("store ids are unique", () => {
    const ids = listStores({ includeInactive: true }).map((s) => s.storeId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(dataset.stores.length);
  });
});
