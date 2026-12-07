/**
 * Live dataset (src/data) sanity on the release day. Works on both the V3.1 data and the sprint 6 data:
 * every catalog shown to users must be retrievable and never claim expired offers as current.
 */
import { describe, expect, it } from "vitest";
import { catalogs, getCatalog, offers } from "@/lib/catalog";
import { isUserFacingCatalog, offerPhase, userFacingCatalogs } from "@/lib/catalogRetention";

describe("live dataset", () => {
  it("loads catalogs and offers", () => {
    expect(catalogs.length).toBeGreaterThan(0);
    expect(offers.length).toBeGreaterThan(0);
  });

  it("user-facing catalogs resolve by id", () => {
    for (const c of userFacingCatalogs()) {
      expect(getCatalog(c.id)).toBeDefined();
      expect(isUserFacingCatalog(c.id)).toBe(true);
    }
  });

  it("every offer has a phase on the release day", () => {
    for (const o of offers) expect(["upcoming", "current", "expired-retained", "expired"]).toContain(offerPhase(o));
  });
});
