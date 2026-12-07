/**
 * Search + V2 catalog runtime on the live dataset (src/data) and the real release date (7. 12. 2026).
 * Works on the V3.1 data and on the sprint 6 data; the retention block runs only once the retained ids exist.
 */
import { describe, expect, it } from "vitest";
import { catalogs, getCatalog } from "@/lib/catalog";
import { getCatalogRepository, latestExpiredWindow, resolveCatalogMode } from "@/lib/catalog/repository";
import { CATEGORY_WORDS, INTENT_CATEGORIES, PRODUCE_STEMS } from "@/lib/search/normalize";

const RETAINED = ["spar-4926", "specialitete-2026", "despar-koper-1926", "spar-4826"];
const hasNewData = RETAINED.every((id) => !!getCatalog(id) && catalogs.some((c) => c.id === id));
const CORE = ["sadje", "zelenjava", "kruh", "meso", "sir", "kava", "pijace", "mlecni-izdelki"];

describe("search lexicon vs live categories", () => {
  const live = getCatalogRepository().categories();
  const referenced = new Set([...Object.values(CATEGORY_WORDS), ...Object.values(INTENT_CATEGORIES).flat(), ...Object.values(PRODUCE_STEMS)]);

  it("core shopping categories exist in the live data", () => {
    expect(CORE.filter((c) => !live.has(c))).toEqual([]);
  });

  it("most lexicon category slugs exist in the live data (taxonomy did not drift)", () => {
    const missing = [...referenced].filter((c) => !live.has(c));
    expect(missing.length / referenced.size).toBeLessThan(0.25);
  });
});

describe("V2 repository on the real date", () => {
  const repo = getCatalogRepository();

  it("never lists a historical catalog and never marks an offer current outside its printed window", () => {
    const asOf = "2026-12-07";
    expect(repo.listPublications().every((p) => !p.historical)).toBe(true);
    for (const v of repo.activeOffers(asOf)) {
      expect(v.historical).toBe(false);
      expect(v.window.from <= asOf && asOf <= v.window.to).toBe(true);
      expect(v.status).toBe("current");
    }
  });

  it.skipIf(!hasNewData)("release day: current mode with offers from the retained catalogs only", async () => {
    const views = repo.activeOffers("2026-12-07");
    expect(views.length).toBeGreaterThan(0);
    expect(new Set(views.map((v) => v.catalog.id)).size).toBeGreaterThan(0);
    for (const v of views) expect(RETAINED).toContain(v.catalog.id);
    expect((await resolveCatalogMode(repo, "2026-12-07")).mode).toBe("current");
  });

  it.skipIf(!hasNewData)("after every printed date: archive mode over retained catalogs (never empty, never current)", async () => {
    const asOf = "2027-05-15";
    expect(repo.activeOffers(asOf)).toEqual([]);
    const mode = await resolveCatalogMode(repo, asOf);
    expect(mode.mode).toBe("archive");
    expect(mode.archive!.catalogIds.length).toBeGreaterThan(0);
    for (const id of mode.archive!.catalogIds) expect(RETAINED).toContain(id);
    expect(latestExpiredWindow(repo.listPublications(), asOf)).not.toBeNull();
  });
});
