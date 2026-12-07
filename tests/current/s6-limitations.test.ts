// S6 known limitations d-1..d-6 (handover/s7/review/R4-engineering.md §d), one named test each (S7 R4 #6).
// d-5 also has a browser test: tests/e2e/release-archive.spec.ts "S6 d-5 …".
// Runs in the "current" project (live src/data, clock pinned to 2026-12-07 by tests/current/setup.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeProducts } from "@/lib/activeCatalog";
import { offers, products } from "@/lib/catalog";
import { hasCurrentOffers, isOfferPriceable, isOfferShoppable, isUserFacingCatalog, offerPhase, userFacingCatalogs } from "@/lib/catalogRetention";
import { offerWindow } from "@/lib/promoCalendar";
import { starterPrompts } from "@/lib/assistant/starters";
import { DEFAULT_RAIL_TITLE, PAST_RAIL_TITLE, railItems, railTitle, initialHomeState, anyCurrent } from "@/components/home/homeState";

const at = (day: string) => new Date(`${day}T12:00:00Z`);
/** Last printed validity among user-facing catalogs; the day after it nothing is current. */
const facingOffers = offers.filter((o) => isUserFacingCatalog(o.catalogId));
const LAST_VALID_TO = facingOffers.map((o) => offerWindow(o)!.to).sort().at(-1)!;
const AFTER_ALL = new Date(Date.parse(`${LAST_VALID_TO}T12:00:00Z`) + 5 * 86_400_000);

afterEach(() => vi.unstubAllEnvs());
// Note: tests/current/setup.ts re-pins the fake clock to 2026-12-07 before each test.

describe("S6 d-1 rail title after expiry", () => {
  it("says 'Aktualni' only while a rail card is current; neutral once every shown offer has expired", () => {
    expect(railTitle(initialHomeState, at("2026-12-07"))).toBe(DEFAULT_RAIL_TITLE);
    // Server clock after every printed validity: the rail still lists retained products, none of them current.
    vi.setSystemTime(AFTER_ALL);
    const rail = railItems(initialHomeState);
    expect(rail.length).toBeGreaterThan(0);
    expect(anyCurrent(rail, AFTER_ALL)).toBe(false);
    expect(railTitle(initialHomeState, AFTER_ALL)).toBe(PAST_RAIL_TITLE);
    expect(railTitle(initialHomeState, AFTER_ALL)).not.toMatch(/aktual/i);
  });
});

describe("S6 d-2 welcome text after expiry", () => {
  it("the 'aktualne' wording is gated on a current offer existing (same phase source as the rail)", () => {
    expect(hasCurrentOffers(at("2026-12-07"))).toBe(true);
    expect(hasCurrentOffers(AFTER_ALL)).toBe(false);
  });
  it("the past-tense welcome copy never calls the catalogs current", async () => {
    const { WELCOME_CURRENT, WELCOME_PAST } = await import("@/components/chat/Welcome");
    expect(WELCOME_CURRENT).toMatch(/aktualne/);
    expect(WELCOME_PAST).not.toMatch(/aktual/i);
  });
});

describe("S6 d-3 upcoming offers: one policy for UI and chat", () => {
  it("an upcoming offer is listable ('Velja od …') but never priced, and never on the priced Home grid", () => {
    const o = facingOffers.find((x) => offerWindow(x)!.from > "2026-12-01")!;
    const before = new Date(Date.parse(`${offerWindow(o)!.from}T12:00:00Z`) - 86_400_000);
    expect(offerPhase(o, before)).toBe("upcoming");
    expect(isOfferShoppable(o, before)).toBe(true);
    expect(isOfferPriceable(o, before)).toBe(false);
    vi.setSystemTime(before);
    expect(activeProducts().some((x) => x.id === o.productId)).toBe(false);
  });
});

describe("S6 d-4 prestige name", () => {
  // Data fix owned by L3 (REQUESTS.md 2026-12-07 L4 -> L3, S6 d-4). `it.fails` documents the open limitation and turns
  // red as soon as the dataset is fixed, so the marker cannot outlive the fix.
  it.fails("the same Ferrero Prestige article carries the brand in its name and one identity key across catalogs", () => {
    const prestige = products.filter((p) => /prestige/i.test(p.name) && p.brand === "Ferrero");
    expect(prestige.length).toBeGreaterThan(0);
    for (const p of prestige) expect(p.name).toMatch(/Ferrero/);
  });
});

describe("S6 d-5 previous catalogs via legacy links", () => {
  it("only user-facing (retained) catalogs are user-facing; every historical one is not", async () => {
    const { viewerCatalogs } = await import("@/lib/catalog");
    const facing = new Set(userFacingCatalogs().map((c) => c.id));
    const historical = viewerCatalogs.filter((c) => c.historical);
    expect(historical.length).toBeGreaterThan(0);
    for (const c of historical) expect(isUserFacingCatalog(c.id), c.id).toBe(false);
    for (const id of facing) expect(isUserFacingCatalog(id)).toBe(true);
  });
});

describe("S6 d-6 forecast starter", () => {
  it("V2 cannot forecast, so the 'Kdaj bo izdelek najbolj znižan?' starter is not offered by default", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_FORECAST", "");
    expect(starterPrompts().map((p) => p.message)).not.toContain("Kdaj bo izdelek najbolj znižan?");
  });
});
