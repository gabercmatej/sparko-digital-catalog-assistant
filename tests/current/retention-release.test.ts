/**
 * Retention policy on the sprint 6 dataset: before / during / after each retained catalog's printed validity,
 * including the page exceptions (DATA-CONTRACT rev. 2). Printed dates are never extended; past offers are
 * "expired-retained" (shown with their printed validity, never current); flag-off restores normal expiry.
 * Skipped while src/data still holds the V3.1 data (the retained ids are absent).
 */
import { describe, expect, it } from "vitest";
import { CATALOG_RETENTION } from "@/config/catalogRetention";
import { catalogs, getCatalog, offers, placements, viewerCatalogs } from "@/lib/catalog";
import {
  hasShoppableOffers,
  pickerCatalogs,
  isOfferShoppable,
  isRetentionActive,
  isUserFacingCatalog,
  offerPhase,
  retentionNotice,
  userFacingCatalogs,
} from "@/lib/catalogRetention";
import { catalogValidity } from "@/lib/offerStatus";
import { isOfferCurrent, offerWindow } from "@/lib/promoCalendar";

const RETAINED = ["spar-4926", "specialitete-2026", "despar-koper-1926", "spar-4826"];
const hasNewData = RETAINED.every((id) => !!getCatalog(id) && catalogs.some((c) => c.id === id));
const OFF = { ...CATALOG_RETENTION, enabled: false };

/** Noon Ljubljana of a day, plus/minus days. */
const at = (day: string, plus = 0) => {
  const d = new Date(`${day}T11:00:00Z`);
  d.setUTCDate(d.getUTCDate() + plus);
  return d;
};

const offersOnPages = (catalogId: string, pages: number[]) => {
  const ids = new Set(placements.filter((p) => p.catalogId === catalogId && pages.includes(p.pdfPageNumber)).map((p) => p.offerId));
  return offers.filter((o) => ids.has(o.id));
};

type Window = { name: string; catalogId: string; pages: number[] | null; from: string; to: string };

const WINDOWS: Window[] = [
  { name: "SPAR 49/26 base", catalogId: "spar-4926", pages: null, from: "2026-12-02", to: "2026-12-08" },
  { name: "SPAR 49/26 PDF 30-31", catalogId: "spar-4926", pages: [30, 31], from: "2026-12-02", to: "2026-12-15" },
  { name: "SPAR 49/26 PDF 35-36", catalogId: "spar-4926", pages: [35, 36], from: "2026-12-02", to: "2026-12-15" },
  { name: "SPAR 49/26 PDF 32-33", catalogId: "spar-4926", pages: [32, 33], from: "2026-12-02", to: "2026-12-31" },
  { name: "Specialitete 2026", catalogId: "specialitete-2026", pages: null, from: "2026-12-02", to: "2026-12-31" },
  { name: "DESPAR Koper 19/26", catalogId: "despar-koper-1926", pages: null, from: "2026-12-02", to: "2026-12-15" },
  { name: "SPAR 48/26 base", catalogId: "spar-4826", pages: null, from: "2026-11-25", to: "2026-12-01" },
  { name: "SPAR 48/26 PDF 34-35", catalogId: "spar-4826", pages: [34, 35], from: "2026-11-25", to: "2026-12-08" },
];

/** Offers that follow the window exactly (per-offer overrides inside a page/catalog are tested by their own dates). */
function windowOffers(w: Window) {
  const pool = w.pages ? offersOnPages(w.catalogId, w.pages) : offers.filter((o) => o.catalogId === w.catalogId);
  return pool.filter((o) => {
    const ow = offerWindow(o);
    return ow?.from === w.from && ow.to === w.to;
  });
}

describe.skipIf(!hasNewData)("catalog retention on the sprint 6 data", () => {
  it("policy is active; only the 4 retained catalogs are user-facing", () => {
    expect(isRetentionActive()).toBe(true);
    expect(userFacingCatalogs().map((c) => c.id).sort()).toEqual([...RETAINED].sort());
    for (const old of ["spar-4426", "spar-4326", "interspar-1526", "despar-koper-1626"]) expect(isUserFacingCatalog(old)).toBe(false);
  });

  it("catalog general validity is the printed one (never extended)", () => {
    for (const w of WINDOWS.filter((x) => !x.pages)) {
      const c = getCatalog(w.catalogId)!;
      expect([c.validFrom, c.validTo]).toEqual([w.from, w.to]);
    }
  });

  describe.each(WINDOWS)("$name ($from → $to)", (w) => {
    const list = windowOffers(w);

    it("has offers on exactly this printed window", () => {
      expect(list.length).toBeGreaterThan(0);
    });

    it("before: upcoming, not current", () => {
      for (const o of list) {
        expect(offerPhase(o, at(w.from, -1))).toBe("upcoming");
        expect(isOfferCurrent(o, at(w.from, -1))).toBe(false);
      }
    });

    it("during (first and last day): current", () => {
      for (const o of list) {
        expect(offerPhase(o, at(w.from))).toBe("current");
        expect(offerPhase(o, at(w.to))).toBe("current");
        expect(isOfferShoppable(o, at(w.to))).toBe(true);
      }
    });

    it("after: expired-retained (shoppable, never current); flag-off: expired, not shoppable", () => {
      for (const o of list) {
        const after = at(w.to, 1);
        expect(offerPhase(o, after)).toBe("expired-retained");
        expect(isOfferCurrent(o, after)).toBe(false);
        expect(isOfferShoppable(o, after)).toBe(true);
        expect(offerPhase(o, after, OFF)).toBe("expired");
        expect(isOfferShoppable(o, after, OFF)).toBe(false);
      }
    });
  });

  it("release day 7. 12.: notice due (48/26 base is past), shopping view never empty", () => {
    const now = at("2026-12-07");
    expect(retentionNotice(now)).toBe(CATALOG_RETENTION.notice);
    expect(hasShoppableOffers(now)).toBe(true);
    expect(retentionNotice(now, OFF)).toBeNull();
  });

  it("after every printed date (2027-05-15): still shoppable with the policy, empty with flag-off", () => {
    const late = at("2027-05-15");
    expect(hasShoppableOffers(late)).toBe(true);
    expect(retentionNotice(late)).toBe(CATALOG_RETENTION.notice);
    expect(offers.filter((o) => RETAINED.includes(o.catalogId)).every((o) => offerPhase(o, late) !== "current")).toBe(true);
    expect(hasShoppableOffers(late, OFF)).toBe(false);
  });

  it("mid-January 2027 (only the long-running p40 offer still printed-valid): shoppable, notice due, retained offers usable", () => {
    const jan = at("2027-01-15");
    expect(hasShoppableOffers(jan)).toBe(true);
    expect(retentionNotice(jan)).toBe(CATALOG_RETENTION.notice);
    const retained = offers.filter((o) => RETAINED.includes(o.catalogId));
    expect(retained.filter((o) => offerPhase(o, jan) === "expired-retained").length).toBeGreaterThan(100);
    expect(retained.every((o) => isOfferShoppable(o, jan))).toBe(true);
  });

  it("before the first catalog (2026-11-20): nothing expired-retained, no notice", () => {
    const early = at("2026-11-20");
    expect(retentionNotice(early)).toBeNull();
    for (const o of offers.filter((x) => RETAINED.includes(x.catalogId))) expect(offerPhase(o, early)).toBe("upcoming");
  });

  it("viewer switcher lists only the 4 retained catalogs; an old one only when it is the one open; flag-off unchanged", () => {
    const { current, earlier } = pickerCatalogs(viewerCatalogs, "spar-4926");
    expect(current.map((c) => c.id).sort()).toEqual([...RETAINED].sort());
    expect(earlier).toEqual([]);
    const viaOldLink = pickerCatalogs(viewerCatalogs, "spar-4426");
    expect(viaOldLink.current.map((c) => c.id).sort()).toEqual([...RETAINED].sort());
    expect(viaOldLink.earlier.map((c) => c.id)).toEqual(viewerCatalogs.some((c) => c.id === "spar-4426") ? ["spar-4426"] : []);
    const off = pickerCatalogs(viewerCatalogs, "spar-4926", OFF);
    expect(off.current.length + off.earlier.length).toBe(viewerCatalogs.length);
  });

  it("catalog card state follows the real date (current / upcoming / past, never current after its pages end)", () => {
    for (const id of RETAINED) {
      const c = getCatalog(id)!;
      const last = [c.validTo, ...c.pageRules.map((r) => r.to)].sort().at(-1)!;
      expect(catalogValidity(c, at(c.validFrom)).state).toBe("current");
      expect(catalogValidity(c, at(c.validFrom, -1)).state).toBe("upcoming");
      expect(catalogValidity(c, at(last, 1)).state).not.toBe("current");
    }
  });
});
