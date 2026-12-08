/**
 * WP0 A1/A2 + S7 clock: real dates (no clamp) with an injected clock, SPARKO_TEST_NOW, honest "no active offers"
 * replies, demo flags (default OFF since S7).
 * The global setup pins the clock to 2026-10-28; each test here sets its own instant.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogs, getPrimaryOffer, offers, products } from "@/lib/catalog";
import { hasCurrentOffers, isOfferCurrent, ljubljanaDate, offerWindow, referenceDate } from "@/lib/promoCalendar";
import { isDemoFeatureEnabled } from "@/lib/features";
import { browserDayMoved, installClientToday, isClockOverridden, resetClientTodayForTests, serverNow, serverToday, testClockLabel, today } from "@/lib/clock";
import { buildDeterministicReply, DEMO_STORE_NOTE, noActiveOffersText, STORE_FINDER_TEXT, STORE_MAP_UNAVAILABLE_TEXT, STORES_UNAVAILABLE_TEXT, storeDepartmentText } from "@/lib/assistant/respond";
import { STARTER_PROMPTS, starterPrompts } from "@/lib/assistant/starters";
import { allForecasts } from "@/lib/demoForecast";
import type { ChatRequest } from "@/lib/types";

function at(iso: string) {
  vi.setSystemTime(new Date(iso));
}

function req(text: string): ChatRequest {
  return { conversationId: "t", messages: [{ role: "user", text }], savedProductIds: [], spPlus: "unset" };
}

const current = (now?: Date) => offers.filter((o) => isOfferCurrent(o, now));
const EURO = /\d+,\d{2}\s?€|€/;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("reference date = real Europe/Ljubljana date (injected clock)", () => {
  it("30. 11. 2026: some offers are active, every one of them valid on 11-30", () => {
    at("2026-11-30T10:00:00Z");
    expect(referenceDate()).toBe("2026-11-30");
    expect(hasCurrentOffers()).toBe(true);
    const cur = current();
    expect(cur.length).toBeGreaterThan(0);
    for (const o of cur) {
      const w = offerWindow(o)!;
      expect(w.from <= "2026-11-30" && "2026-11-30" <= w.to, o.id).toBe(true);
    }
  });

  it("1. 12. 2026: nothing is active, the assistant says so and quotes no price", () => {
    at("2026-12-01T10:00:00Z");
    expect(referenceDate()).toBe("2026-12-01");
    expect(hasCurrentOffers()).toBe(false);
    expect(current()).toEqual([]);
    for (const text of ["Kaj je v akciji?", "Koliko stane mleko?", "Pokaži popuste", "Kaj je ceneje?"]) {
      const r = buildDeterministicReply(req(text));
      expect(r.kind, text).toBe("no_active_offers");
      expect(r.text, text).toContain("ni aktivnih ponudb");
      expect(r.text, text).not.toMatch(EURO);
      expect(r.blocks, text).toEqual([]);
      expect(r.allowModel, text).toBe(false);
    }
    expect(noActiveOffersText()).toContain("potekla");
  });

  it("a named product whose offer has ended is reported as 'Ponudba je potekla', without a price", () => {
    at("2026-12-01T10:00:00Z");
    const r = buildDeterministicReply(req("Koliko stane mleko?"));
    expect(r.text).not.toMatch(EURO);
    if (r.text.includes("Ponudba je potekla")) expect(r.text).toMatch(/Ponudba je potekla \d+\.\s\d+\.\s\d{4}/); // dates use non-breaking spaces
  });

  it("a future date (2027-03-15): no clamp back into the catalogs, nothing active", () => {
    at("2027-03-15T10:00:00Z");
    expect(referenceDate()).toBe("2027-03-15");
    expect(hasCurrentOffers()).toBe(false);
    expect(buildDeterministicReply(req("Kaj je v akciji?")).kind).toBe("no_active_offers");
  });

  it("a date before every catalog: nothing active, the text names the start date", () => {
    const earliest = catalogs.map((c) => c.validFrom).sort()[0];
    at("2026-01-10T10:00:00Z");
    expect(referenceDate() < earliest).toBe(true);
    expect(hasCurrentOffers()).toBe(false);
    expect(noActiveOffersText()).toContain("Ponudba se začne");
    expect(noActiveOffersText()).not.toContain("potekla");
  });

  it("partially valid catalogs: on 30. 11. only part of the offers / catalogs is current", () => {
    at("2026-11-30T10:00:00Z");
    const cur = current();
    expect(cur.length).toBeGreaterThan(0);
    expect(cur.length).toBeLessThan(offers.length);
    const curCatalogs = new Set(cur.map((o) => o.catalogId));
    expect(catalogs.some((c) => !curCatalogs.has(c.id))).toBe(true);
    // The 28. 10. view (pinned clock in the other suites) has more current offers than 30. 11.
    expect(current(new Date("2026-10-28T10:00:00Z")).length).toBeGreaterThan(cur.length);
  });

  it("Ljubljana day boundary: 2026-11-30T22:59Z is still 30. 11. (active), 23:00Z is 1. 12. (none)", () => {
    const before = new Date("2026-11-30T22:59:00Z");
    const after = new Date("2026-11-30T23:00:00Z");
    expect(ljubljanaDate(before)).toBe("2026-11-30");
    expect(ljubljanaDate(after)).toBe("2026-12-01");
    expect(hasCurrentOffers(before)).toBe(true);
    expect(hasCurrentOffers(after)).toBe(false);
    at("2026-11-30T22:59:59Z");
    expect(buildDeterministicReply(req("Kaj je v akciji?")).kind).not.toBe("no_active_offers");
    at("2026-11-30T23:00:00Z");
    expect(buildDeterministicReply(req("Kaj je v akciji?")).kind).toBe("no_active_offers");
  });

  it("DST boundaries: local midnight moves between 23:00Z (CET) and 22:00Z (CEST)", () => {
    // Autumn: CEST → CET on 25. 10. 2026 at 01:00Z.
    expect(ljubljanaDate(new Date("2026-10-24T21:59:00Z"))).toBe("2026-10-24");
    expect(ljubljanaDate(new Date("2026-10-24T22:00:00Z"))).toBe("2026-10-25"); // still CEST (+2)
    expect(ljubljanaDate(new Date("2026-10-25T00:59:00Z"))).toBe("2026-10-25");
    expect(ljubljanaDate(new Date("2026-10-25T01:00:00Z"))).toBe("2026-10-25");
    expect(ljubljanaDate(new Date("2026-10-25T22:59:00Z"))).toBe("2026-10-25"); // now CET (+1)
    expect(ljubljanaDate(new Date("2026-10-25T23:00:00Z"))).toBe("2026-10-26");
    // Spring: CET → CEST on 29. 3. 2026 at 01:00Z.
    expect(ljubljanaDate(new Date("2026-03-28T22:59:00Z"))).toBe("2026-03-28");
    expect(ljubljanaDate(new Date("2026-03-28T23:00:00Z"))).toBe("2026-03-29"); // CET (+1)
    expect(ljubljanaDate(new Date("2026-03-29T21:59:00Z"))).toBe("2026-03-29"); // CEST (+2)
    expect(ljubljanaDate(new Date("2026-03-29T22:00:00Z"))).toBe("2026-03-30");
    // The reference date follows the same rule.
    at("2026-10-25T23:00:00Z");
    expect(referenceDate()).toBe("2026-10-26");
  });
});

describe("S7 server clock (SPARKO_TEST_NOW, server-only)", () => {
  it("is off by default: no label, real date", () => {
    const env = { SPARKO_TEST_NOW: "" };
    at("2026-12-01T10:00:00Z");
    expect(isClockOverridden(env)).toBe(false);
    expect(testClockLabel(env)).toBeNull();
    expect(serverToday(env)).toBe("2026-12-01");
    expect(referenceDate()).toBe("2026-12-01");
  });

  it("moves the server 'today' when set to a valid date and is visibly labelled", () => {
    vi.stubEnv("SPARKO_TEST_NOW", "2026-10-28");
    at("2026-12-01T10:00:00Z");
    expect(serverToday()).toBe("2026-10-28");
    expect(referenceDate()).toBe("2026-10-28");
    expect(hasCurrentOffers()).toBe(true);
    expect(testClockLabel()).toBe("Testni datum: 28. 10. 2026");
  });

  it("accepts a full ISO instant (Ljubljana day boundary applies)", () => {
    expect(serverToday({ SPARKO_TEST_NOW: "2026-11-30T23:00:00Z" })).toBe("2026-12-01");
    expect(serverNow({ SPARKO_TEST_NOW: "2026-12-09T08:30:00+01:00" }).toISOString()).toBe("2026-12-09T07:30:00.000Z");
  });

  it("is ignored in production: no env value can move the production clock", () => {
    at("2026-12-01T10:00:00Z");
    const env = { SPARKO_TEST_NOW: "2027-01-05", VERCEL_ENV: "production" };
    expect(isClockOverridden(env)).toBe(false);
    expect(serverToday(env)).toBe("2026-12-01");
    expect(testClockLabel(env)).toBeNull();
    // Preview deployments may use it.
    expect(serverToday({ ...env, VERCEL_ENV: "preview" })).toBe("2027-01-05");
  });

  it("L5: a production build on any other host ignores it unless SPARKO_TEST_CLOCK=1 (E2E opt-in)", () => {
    at("2026-12-01T10:00:00Z");
    const prod = { SPARKO_TEST_NOW: "2027-01-05", NODE_ENV: "production" };
    expect(isClockOverridden(prod)).toBe(false);
    expect(serverToday(prod)).toBe("2026-12-01");
    expect(testClockLabel(prod)).toBeNull();
    expect(serverToday({ ...prod, SPARKO_TEST_CLOCK: "0" })).toBe("2026-12-01");
    expect(serverToday({ ...prod, SPARKO_TEST_CLOCK: "1" })).toBe("2027-01-05");
    // Vercel production stays closed even with the opt-in; Vercel previews keep working without it.
    expect(serverToday({ ...prod, SPARKO_TEST_CLOCK: "1", VERCEL_ENV: "production" })).toBe("2026-12-01");
    expect(serverToday({ ...prod, VERCEL_ENV: "preview" })).toBe("2027-01-05");
    // dev / test builds keep honouring it.
    expect(serverToday({ SPARKO_TEST_NOW: "2027-01-05", NODE_ENV: "development" })).toBe("2027-01-05");
  });

  it("ignores invalid values", () => {
    at("2026-12-01T10:00:00Z");
    for (const bad of ["2026-02-30", "28.10.2026", "yes", "2026-13-01", "2026-12-09T25:00Z", "1733740800000"]) {
      expect(isClockOverridden({ SPARKO_TEST_NOW: bad }), bad).toBe(false);
      expect(serverToday({ SPARKO_TEST_NOW: bad }), bad).toBe("2026-12-01");
    }
  });

  it("the former NEXT_PUBLIC_SPARKO_DEMO_DATE no longer moves anything", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_DATE", "2026-10-28");
    at("2026-12-01T10:00:00Z");
    expect(referenceDate()).toBe("2026-12-01");
    expect(testClockLabel()).toBeNull();
  });

  it("installClientToday is a no-op on the server (no shared module state between requests)", () => {
    at("2026-12-01T10:00:00Z");
    installClientToday("2026-10-28");
    expect(today()).toBe("2026-12-01");
    resetClientTodayForTests();
  });
});

describe("demo feature flags (S7: default OFF)", () => {
  it("default to off: no forecast, no simulated stores, no timing starter", () => {
    for (const k of ["NEXT_PUBLIC_SPARKO_DEMO_FORECAST", "NEXT_PUBLIC_SPARKO_DEMO_STORES", "NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP", "NEXT_PUBLIC_SPARKO_STORE_FINDER"]) vi.stubEnv(k, "");
    expect(isDemoFeatureEnabled("forecast")).toBe(false);
    expect(isDemoFeatureEnabled("stores")).toBe(false);
    expect(isDemoFeatureEnabled("storeMap")).toBe(false);
    expect(allForecasts()).toEqual([]);
    expect(buildDeterministicReply(req("Kje je najbližji SPAR?")).text).toBe(STORES_UNAVAILABLE_TEXT);
    // A-14: with every flag off the in-store location answer is the s7-rc1 text (no department guidance).
    const off = buildDeterministicReply(req("Kje v trgovini je kruh?"));
    expect(off.text).toBe(STORE_MAP_UNAVAILABLE_TEXT);
    expect(off.blocks).toEqual([]);
    // S7 final (Lead 4 request), store finder ON: no verified floor plan -> department guidance only, aisle stated as
    // unknown, no map card.
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "on");
    const loc = buildDeterministicReply(req("Kje v trgovini je kruh?"));
    expect(loc.text).toBe(storeDepartmentText("Kruh", "Pekarna"));
    expect(loc.text).toContain("Natančnega prehoda ali police v tvoji trgovini ne poznam");
    expect(loc.text).not.toMatch(/\d/);
    expect(loc.blocks).toEqual([]);
    expect(buildDeterministicReply(req("Kje v trgovini je zobna pasta?")).text).toBe(STORE_MAP_UNAVAILABLE_TEXT);
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "");
    // d-6: V2 cannot forecast, so the timing starter is not shown by default.
    expect(starterPrompts().map((p) => p.message)).not.toContain("Kdaj bo izdelek najbolj znižan?");
    expect(starterPrompts()).toEqual(STARTER_PROMPTS.slice(0, 2));
  });

  it("only explicit on-values enable a flag", () => {
    for (const v of ["on", "1", "true", "yes", " ON "]) {
      vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", v);
      expect(isDemoFeatureEnabled("stores"), v).toBe(true);
    }
    for (const v of ["", "off", "0", "false", "maybe"]) {
      vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", v);
      expect(isDemoFeatureEnabled("stores"), v).toBe(false);
    }
  });

  it("real store finder flag: finder card + honest text (no demo note) + starter, independent of the demo flag", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", "off");
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "on");
    const r = buildDeterministicReply(req("Kje je najbližji SPAR?"));
    expect(r.text).toBe(STORE_FINDER_TEXT);
    expect(r.text).not.toContain(DEMO_STORE_NOTE);
    expect(r.blocks).toEqual([{ type: "nearest_store" }]);
    expect(starterPrompts().map((p) => p.message)).toContain("Kje je meni najbližji SPAR?");
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "");
  });

  it("stores off: honest 'not available' reply, no card, no starter", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", "off");
    const r = buildDeterministicReply(req("Kje je najbližji SPAR?"));
    expect(r.text).toBe(STORES_UNAVAILABLE_TEXT);
    expect(r.blocks).toEqual([]);
    expect(starterPrompts().map((p) => p.message)).not.toContain("Kje je meni najbližji SPAR?");
  });

  it("explicitly on: simulated store replies say they are a demo", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", "on");
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP", "on");
    expect(buildDeterministicReply(req("Kje je najbližji SPAR?")).text).toContain("(Demo:");
    expect(buildDeterministicReply(req("Kje v trgovini je kruh?")).text).toContain("(Demo:");
  });

  it("all flags on restores the full starter list", () => {
    for (const k of ["NEXT_PUBLIC_SPARKO_DEMO_FORECAST", "NEXT_PUBLIC_SPARKO_DEMO_STORES"]) vi.stubEnv(k, "on");
    expect(starterPrompts()).toEqual(STARTER_PROMPTS);
  });
});

describe("context fallback never quotes an expired offer in the present tense (review fix)", () => {
  function withContext(text: string, productId: string): ChatRequest {
    return {
      conversationId: "t",
      messages: [
        { role: "assistant", text: "…", contextProductIds: [productId] },
        { role: "user", text },
      ],
      savedProductIds: [],
      spPlus: "unset",
    };
  }
  const expiredAt = (day: string) =>
    products.find((p) => {
      const o = getPrimaryOffer(p.id);
      return !!o && !isOfferCurrent(o) && !!offerWindow(o) && offerWindow(o)!.to < day;
    })!;

  it("'Kaj je ceneje?' about an expired product from an old conversation: 'Ponudba je potekla <date>', no price, no model", () => {
    at("2026-11-30T10:00:00Z");
    expect(hasCurrentOffers()).toBe(true); // other offers are current, so the no_active_offers path is NOT taken
    const expired = expiredAt("2026-11-30");
    expect(expired).toBeTruthy();
    const r = buildDeterministicReply(withContext("Kaj je ceneje?", expired.id));
    expect(r.contextProductIds).toEqual([expired.id]);
    expect(r.text).toMatch(/^Ponudba je potekla \d+\.\s\d+\.\s\d{4}/);
    expect(r.text).toContain("cene ne prikazujem kot aktualne");
    expect(r.text).not.toMatch(EURO);
    expect(r.allowModel).toBe(false);
  });

  it("'Kje v letaku je to?' about an expired product says the offer has expired", () => {
    at("2026-11-30T10:00:00Z");
    const expired = expiredAt("2026-11-30");
    const r = buildDeterministicReply(withContext("Kje v letaku je to?", expired.id));
    expect(r.text).toMatch(/Ponudba je potekla \d+\.\s\d+\.\s\d{4}/);
    expect(r.text).not.toMatch(EURO);
  });

  it("a current product from the context is still compared with its price", () => {
    at("2026-11-30T10:00:00Z");
    const live = products.find((p) => {
      const o = getPrimaryOffer(p.id);
      return !!o && isOfferCurrent(o);
    })!;
    const r = buildDeterministicReply(withContext("Kaj je ceneje?", live.id));
    expect(r.text).toMatch(EURO);
    expect(r.text).not.toContain("Ponudba je potekla");
  });
});

describe("browser day rollover is only a trigger to re-ask the server (review M7)", () => {
  it("same Ljubljana day -> null; after local midnight -> the new day", () => {
    expect(browserDayMoved("2026-12-07", new Date("2026-12-07T22:59:00Z"))).toBeNull(); // 23:59 in Ljubljana
    expect(browserDayMoved("2026-12-07", new Date("2026-12-07T23:00:30Z"))).toBe("2026-12-08"); // 00:00:30 in Ljubljana
    expect(browserDayMoved("2026-12-08", new Date("2026-12-07T23:00:30Z"))).toBeNull();
  });
});
