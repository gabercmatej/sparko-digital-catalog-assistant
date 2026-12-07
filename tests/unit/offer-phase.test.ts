import { describe, expect, it } from "vitest";
import {
  earliestValidFrom,
  isIsoDate,
  isPastPrintedValidity,
  isPhaseListable,
  isPhasePriceable,
  latestValidTo,
  ljubljanaDay,
  phaseOf,
  phaseRank,
  printedStatus,
  resolveWindow,
  type OfferPhase,
} from "@/lib/offerPhase";

const W = { from: "2026-12-02", to: "2026-12-08" };

describe("offerPhase contract (docs/s7/CONTRACTS.md §1)", () => {
  it.each<[string, boolean, OfferPhase]>([
    ["2026-12-01", false, "upcoming"],
    ["2026-12-01", true, "upcoming"],
    ["2026-12-02", false, "current"],
    ["2026-12-07", true, "current"],
    ["2026-12-08", false, "current"],
    ["2026-12-09", false, "expired"],
    ["2026-12-09", true, "expired-retained"],
    ["2027-01-05", true, "expired-retained"],
  ])("phaseOf on %s (retained=%s) is %s", (today, retained, phase) => {
    expect(phaseOf(W, today, retained)).toBe(phase);
  });

  it("treats a missing window as not valid today", () => {
    expect(phaseOf(null, "2026-12-07", false)).toBe("expired");
    expect(phaseOf(null, "2026-12-07", true)).toBe("expired-retained");
  });

  it("rejects a malformed today instead of comparing garbage", () => {
    expect(() => phaseOf(W, "7. 12. 2026", false)).toThrow(RangeError);
    expect(() => phaseOf(W, "2026-02-30", false)).toThrow(RangeError);
  });

  it("printedStatus ignores retention", () => {
    expect(printedStatus(W, "2026-12-01")).toBe("upcoming");
    expect(printedStatus(W, "2026-12-08")).toBe("current");
    expect(printedStatus(W, "2026-12-09")).toBe("expired");
  });

  it("resolves the window by precedence offer > page rule > catalog", () => {
    const catalog = { validFrom: "2026-12-02", validTo: "2026-12-08" };
    const pageRules = [{ pdfPages: [22, 23], from: "2026-12-02", to: "2026-12-31" }];
    expect(resolveWindow({ offer: { from: "2026-12-04", to: "2026-12-06" }, pdfPage: 22, pageRules, catalog })).toEqual({
      from: "2026-12-04",
      to: "2026-12-06",
      source: "offer",
    });
    expect(resolveWindow({ offer: { from: null, to: null }, pdfPage: 22, pageRules, catalog })).toEqual({
      from: "2026-12-02",
      to: "2026-12-31",
      source: "page_rule",
    });
    expect(resolveWindow({ offer: null, pdfPage: 5, pageRules, catalog })).toEqual({
      from: "2026-12-02",
      to: "2026-12-08",
      source: "catalog",
    });
  });

  it("never guesses a window from half or inverted dates", () => {
    const catalog = { validFrom: "2026-12-02", validTo: "2026-12-08" };
    expect(resolveWindow({ offer: { from: "2026-12-04", to: null }, catalog })?.source).toBe("catalog");
    expect(resolveWindow({ offer: { from: "2026-12-09", to: "2026-12-04" }, catalog })?.source).toBe("catalog");
    expect(resolveWindow({ offer: { from: "2026-12-04", to: null } })).toBeNull();
    expect(resolveWindow({ catalog: { validFrom: "x", validTo: "y" } })).toBeNull();
  });

  it("separates listable, priceable and past-validity", () => {
    const phases: OfferPhase[] = ["upcoming", "current", "expired-retained", "expired"];
    expect(phases.map(isPhaseListable)).toEqual([true, true, true, false]);
    expect(phases.map(isPhasePriceable)).toEqual([false, true, true, false]);
    expect(phases.map(isPastPrintedValidity)).toEqual([false, false, true, true]);
    expect(phases.map(phaseRank)).toEqual([2, 0, 1, 3]);
  });

  it("finds the latest validity across cover, page rules and offers", () => {
    const windows = [W, { from: "2026-12-02", to: "2026-12-31" }, null, { from: "2026-11-25", to: "2026-12-01" }];
    expect(latestValidTo(windows)).toBe("2026-12-31");
    expect(earliestValidFrom(windows)).toBe("2026-11-25");
    expect(latestValidTo([])).toBeNull();
  });

  it("derives the Ljubljana day from an instant, across midnight and DST", () => {
    expect(ljubljanaDay(new Date("2026-12-07T22:59:59Z"))).toBe("2026-12-07");
    expect(ljubljanaDay(new Date("2026-12-07T23:00:00Z"))).toBe("2026-12-08");
    expect(ljubljanaDay(new Date("2026-07-01T21:59:59Z"))).toBe("2026-07-01");
    expect(ljubljanaDay(new Date("2026-07-01T22:00:00Z"))).toBe("2026-07-02");
  });

  it("validates ISO dates strictly", () => {
    expect(isIsoDate("2026-12-07")).toBe(true);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("2026-2-3")).toBe(false);
    expect(isIsoDate(20261207)).toBe(false);
  });
});
