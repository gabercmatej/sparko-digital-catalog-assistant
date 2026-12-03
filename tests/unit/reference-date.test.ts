/**
 * WP0 A1/A2: real dates (no clamp) with an injected clock, honest "no active offers" replies, demo flags.
 * The global setup pins the clock to 2026-10-28; each test here sets its own instant.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogs, getPrimaryOffer, offers, products } from "@/lib/catalog";
import { hasCurrentOffers, isOfferCurrent, ljubljanaDate, offerWindow, referenceDate } from "@/lib/promoCalendar";
import { demoDateLabel, demoReferenceDate, isDemoFeatureEnabled } from "@/lib/features";
import { buildDeterministicReply, noActiveOffersText, STORE_MAP_UNAVAILABLE_TEXT, STORES_UNAVAILABLE_TEXT } from "@/lib/assistant/respond";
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

describe("explicit demo date (NEXT_PUBLIC_SPARKO_DEMO_DATE)", () => {
  it("is off by default: no label, real date", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_DATE", "");
    at("2026-12-01T10:00:00Z");
    expect(demoReferenceDate()).toBeNull();
    expect(demoDateLabel()).toBeNull();
    expect(referenceDate()).toBe("2026-12-01");
  });

  it("pins 'today' when set to a valid date and is visibly labelled", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_DATE", "2026-10-28");
    at("2026-12-01T10:00:00Z");
    expect(referenceDate()).toBe("2026-10-28");
    expect(hasCurrentOffers()).toBe(true);
    expect(demoDateLabel()).toBe("Demo datum: 28. 10. 2026");
  });

  it("ignores invalid values", () => {
    at("2026-12-01T10:00:00Z");
    for (const bad of ["2026-02-30", "28.10.2026", "yes", "2026-13-01"]) {
      vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_DATE", bad);
      expect(demoReferenceDate(), bad).toBeNull();
      expect(referenceDate(), bad).toBe("2026-12-01");
    }
  });
});

describe("demo feature flags", () => {
  it("default to on", () => {
    for (const k of ["NEXT_PUBLIC_SPARKO_DEMO_FORECAST", "NEXT_PUBLIC_SPARKO_DEMO_STORES", "NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP"]) vi.stubEnv(k, "");
    expect(isDemoFeatureEnabled("forecast")).toBe(true);
    expect(isDemoFeatureEnabled("stores")).toBe(true);
    expect(isDemoFeatureEnabled("storeMap")).toBe(true);
    expect(starterPrompts()).toEqual(STARTER_PROMPTS);
  });

  it("forecast off: no forecasts and no timing starter", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_FORECAST", "off");
    expect(isDemoFeatureEnabled("forecast")).toBe(false);
    expect(allForecasts()).toEqual([]);
    expect(starterPrompts()).toEqual(STARTER_PROMPTS.filter((_, i) => i !== 3));
  });

  it("stores off: honest 'not available' reply, no card, no starter", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORES", "false");
    const r = buildDeterministicReply(req("Kje je najbližji SPAR?"));
    expect(r.text).toBe(STORES_UNAVAILABLE_TEXT);
    expect(r.blocks).toEqual([]);
    expect(starterPrompts()).toEqual(STARTER_PROMPTS.filter((_, i) => i !== 2));
  });

  it("store map off: honest 'not available' reply, no map", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP", "0");
    const r = buildDeterministicReply(req("Kje v trgovini je kruh?"));
    expect(r.text).toBe(STORE_MAP_UNAVAILABLE_TEXT);
    expect(r.blocks).toEqual([]);
  });

  it("on: simulated store replies say they are a demo", () => {
    expect(buildDeterministicReply(req("Kje je najbližji SPAR?")).text).toContain("(Demo:");
    expect(buildDeterministicReply(req("Kje v trgovini je kruh?")).text).toContain("(Demo:");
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
