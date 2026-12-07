/**
 * Catalog retention policy (src/config/catalogRetention.ts + src/lib/catalogRetention.ts).
 * The production config names the S6 catalogs, which are absent from the pinned V3.1 test data, so the policy is
 * INERT here (historical behaviour unchanged). The behaviour itself is checked with a config that retains V3.1's
 * spar-4326 (printed 21.–27. 10., pages 3/36 → 3. 11.) — same code path as the real ids.
 */
import { afterEach, describe, expect, it } from "vitest";
import { CATALOG_RETENTION, type CatalogRetentionConfig } from "@/config/catalogRetention";
import { offers } from "@/lib/catalog";
import {
  hasShoppableOffers,
  isOfferShoppable,
  isRetained,
  isRetentionActive,
  isUserFacingCatalog,
  offerPhase,
  retentionNotice,
  userFacingCatalogs,
} from "@/lib/catalogRetention";
import { offerStatusText, catalogValidity } from "@/lib/offerStatus";
import { getCatalog } from "@/lib/catalog";

const cfg: CatalogRetentionConfig = { ...CATALOG_RETENTION, retainedCatalogIds: ["spar-4326"] };
const off: CatalogRetentionConfig = { ...cfg, enabled: false };
const offer = (id: string) => {
  const o = offers.find((x) => x.id === id);
  if (!o) throw new Error(id);
  return o;
};
const base = offer("offer-bonboni-halloween-4326"); // catalog default, to 27. 10.
const page = offer("offer-steklen-kozarcek-lobanja-4326"); // page rule, to 3. 11.
const other = offers.find((o) => o.catalogId === "spar-4426")!;
const d = (s: string) => new Date(`${s}T10:00:00Z`);

afterEach(() => {
  delete process.env.NEXT_PUBLIC_SPARKO_CATALOG_RETENTION;
});

describe("production config on the pinned V3.1 data", () => {
  it("is inert (none of the retained ids exist) — normal expiry behaviour", () => {
    expect(CATALOG_RETENTION.retainedCatalogIds).toEqual(["spar-4926", "specialitete-2026", "despar-koper-1926", "spar-4826"]);
    expect(isRetentionActive()).toBe(false);
    expect(isUserFacingCatalog("spar-4426")).toBe(true);
    expect(retentionNotice(d("2026-12-07"))).toBeNull();
    expect(offerPhase(base, d("2026-11-05"))).toBe("expired");
    expect(isOfferShoppable(base, d("2026-11-05"))).toBe(false);
  });
});

describe("retention active (spar-4326 retained)", () => {
  it("only retained catalogs are user-facing; others still resolve by id", () => {
    expect(isRetentionActive(cfg)).toBe(true);
    expect(userFacingCatalogs(cfg).map((c) => c.id)).toEqual(["spar-4326"]);
    expect(isUserFacingCatalog("spar-4426", cfg)).toBe(false);
    expect(getCatalog("spar-4426")).toBeTruthy();
    expect(isOfferShoppable(other, d("2026-10-28"), cfg)).toBe(false);
  });

  it.each([
    ["2026-10-20", "upcoming", "upcoming"],
    ["2026-10-21", "current", "current"],
    ["2026-10-27", "current", "current"],
    ["2026-10-28", "expired-retained", "current"],
    ["2026-11-03", "expired-retained", "current"],
    ["2026-11-04", "expired-retained", "expired-retained"],
    ["2026-12-31", "expired-retained", "expired-retained"],
  ])("on %s: default page %s, page-rule page %s; both stay shoppable", (day, basePhase, pagePhase) => {
    expect(offerPhase(base, d(day), cfg)).toBe(basePhase);
    expect(offerPhase(page, d(day), cfg)).toBe(pagePhase);
    expect(isOfferShoppable(base, d(day), cfg)).toBe(true);
    expect(isOfferShoppable(page, d(day), cfg)).toBe(true);
    expect(hasShoppableOffers(d(day), cfg)).toBe(true);
  });

  it("shows the notice only once something is past its printed validity", () => {
    expect(retentionNotice(d("2026-10-20"), cfg)).toBeNull(); // nothing expired yet (upcoming)
    expect(retentionNotice(d("2026-10-21"), cfg)).toBeNull();
    // 22. 10.: a one-day offer (offer-splendid-…-4326, printed 21. 10.) is already past its validity
    expect(retentionNotice(d("2026-10-22"), cfg)).toBe(CATALOG_RETENTION.notice);
    expect(retentionNotice(d("2026-10-28"), cfg)).toBe(CATALOG_RETENTION.notice);
    expect(retentionNotice(d("2026-12-07"), cfg)).toBe(CATALOG_RETENTION.notice);
  });

  it("printed validity is never extended", () => {
    expect(base.validity.to).toBe("2026-10-27");
    expect(isRetained("spar-4326", cfg)).toBe(true);
  });
});

describe("turning the policy off restores normal expiry", () => {
  it("config flag", () => {
    expect(isRetentionActive(off)).toBe(false);
    expect(isUserFacingCatalog("spar-4426", off)).toBe(true);
    expect(offerPhase(base, d("2026-10-28"), off)).toBe("expired");
    expect(isOfferShoppable(base, d("2026-10-28"), off)).toBe(false);
    expect(retentionNotice(d("2026-10-28"), off)).toBeNull();
  });

  it("env NEXT_PUBLIC_SPARKO_CATALOG_RETENTION=off", () => {
    process.env.NEXT_PUBLIC_SPARKO_CATALOG_RETENTION = "off";
    expect(isRetentionActive(cfg)).toBe(false);
    expect(isOfferShoppable(base, d("2026-10-28"), cfg)).toBe(false);
  });
});

describe("labels on the default config stay V3.1-truthful", () => {
  it("expired offer is not labelled current", () => {
    expect(offerStatusText(base, d("2026-11-05"))).toBeTruthy();
    expect(catalogValidity(getCatalog("spar-4326")!, d("2026-11-05")).state).toBe("expired");
  });
});
