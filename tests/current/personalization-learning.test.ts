/** Deterministic learning: weights, temporary vs long-term, confidence, decay, idempotency, sensitive data. */
import { describe, expect, it } from "vitest";
import { products } from "@/lib/catalog";
import { applyEvent, applyStated, clearInferred, confidence, CONFIDENT, DAILY_EVENT_CAP, isActivePref, isLongTerm, prune, SEEN_RING, TEMP_TTL_DAYS } from "@/lib/personalization/learn";
import { isSensitiveProduct } from "@/lib/personalization/policy";
import { newProfile, prefKey, shoppingEventSchema, type Profile } from "@/lib/personalization/schema";
import { at, browse, chat, currentIn, RELEASE_NOW, save, view } from "./helpers/personalization";

const enabled = (now: Date = RELEASE_NOW): Profile => ({ ...newProfile("u1", now), enabled: true });
const kava = currentIn("kava");
const cat = (p: Profile, slug: string) => p.prefs[prefKey("category", slug)];

describe("signal weights", () => {
  it("a save counts more than a view, and repeated same-day views are damped", () => {
    const a = enabled();
    applyEvent(a, save(kava[0].id), RELEASE_NOW);
    const b = enabled();
    for (let i = 0; i < 5; i++) applyEvent(b, view(kava[0].id), RELEASE_NOW);
    expect(cat(a, "kava").score).toBeGreaterThan(cat(b, "kava").score);
    // 5 views on one day: 0.5 + 0.25 + 0.167 + ... < 5 × 0.5
    expect(cat(b, "kava").score).toBeLessThan(1.25);
  });

  it("one query never defines a user: a single interaction stays below CONFIDENT", () => {
    for (const e of [save(kava[0].id), chat(["kava"]), browse("kava"), view(kava[0].id)]) {
      const p = enabled();
      applyEvent(p, e, RELEASE_NOW);
      expect(confidence(cat(p, "kava"), RELEASE_NOW)).toBeLessThan(CONFIDENT);
      expect(isLongTerm(cat(p, "kava"))).toBe(false);
    }
  });

  it("repeated saves raise confidence; time decay lowers it", () => {
    const p = enabled();
    applyEvent(p, save(kava[0].id), RELEASE_NOW);
    const one = confidence(cat(p, "kava"), RELEASE_NOW);
    applyEvent(p, save(kava[1].id), at(1));
    const two = confidence(cat(p, "kava"), at(1));
    expect(two).toBeGreaterThan(one);
    expect(two).toBeGreaterThanOrEqual(CONFIDENT);
    expect(confidence(cat(p, "kava"), at(43))).toBeLessThan(two / 2);
  });

  it("an unsave weakens an inferred preference but never creates a dislike", () => {
    const p = enabled();
    applyEvent(p, save(kava[0].id), RELEASE_NOW);
    const before = cat(p, "kava").score;
    applyEvent(p, { type: "unsave", eventId: "unsave:1", productId: kava[0].id }, RELEASE_NOW);
    expect(cat(p, "kava")?.score ?? 0).toBeLessThan(before);
    expect(Object.values(p.prefs).some((x) => x.polarity === "dislike")).toBe(false);
  });
});

describe("temporary needs vs long-term preferences", () => {
  it("a one-off request expires after TEMP_TTL_DAYS and never becomes permanent", () => {
    const p = enabled();
    applyEvent(p, chat(["zelenjava"]), RELEASE_NOW);
    const pref = cat(p, "zelenjava");
    expect(pref.expiresAt).not.toBeNull();
    expect(isLongTerm(pref)).toBe(false);
    expect(isActivePref(pref, at(TEMP_TTL_DAYS - 1))).toBe(true);
    expect(isActivePref(pref, at(TEMP_TTL_DAYS + 1))).toBe(false);
    prune(p, at(TEMP_TTL_DAYS + 1));
    expect(cat(p, "zelenjava")).toBeUndefined();
  });

  it("many requests on ONE day still stay temporary; support on two days makes it long-term", () => {
    const p = enabled();
    for (let i = 0; i < 6; i++) applyEvent(p, chat(["zelenjava"]), RELEASE_NOW);
    expect(isLongTerm(cat(p, "zelenjava"))).toBe(false);
    expect(confidence(cat(p, "zelenjava"), RELEASE_NOW)).toBeLessThan(CONFIDENT);
    applyEvent(p, chat(["zelenjava"]), at(2));
    expect(isLongTerm(cat(p, "zelenjava"))).toBe(true);
  });
});

describe("idempotency and bounds", () => {
  it("the same eventId is applied once", () => {
    const p = enabled();
    const e = save(kava[0].id);
    expect(applyEvent(p, e, RELEASE_NOW)).toBe("applied");
    const snapshot = JSON.stringify(p.prefs);
    expect(applyEvent(p, e, at(1))).toBe("duplicate");
    expect(JSON.stringify(p.prefs)).toBe(snapshot);
  });

  it("the idempotency ring and the daily event cap are bounded", () => {
    const p = enabled();
    for (let i = 0; i < DAILY_EVENT_CAP + 10; i++) applyEvent(p, browse("kava"), RELEASE_NOW);
    expect(p.seen.length).toBe(SEEN_RING);
    expect(p.stats.capped).toBe(10);
  });

  it("a disabled profile learns nothing", () => {
    const p = newProfile("u1", RELEASE_NOW);
    expect(applyEvent(p, save(kava[0].id), RELEASE_NOW)).toBe("disabled");
    expect(p.prefs).toEqual({});
    expect(p.seen).toEqual([]);
  });

  it("unknown products and categories are ignored, client facts are never trusted", () => {
    const p = enabled();
    expect(applyEvent(p, { type: "save", eventId: "x1", productId: "does-not-exist" }, RELEASE_NOW)).toBe("ignored");
    expect(applyEvent(p, browse("ni-kategorija"), RELEASE_NOW)).toBe("ignored");
    expect(p.prefs).toEqual({});
    // The schema only accepts ids/slugs: no free text, no client-supplied category/brand for product events.
    expect(shoppingEventSchema.safeParse({ type: "save", eventId: "x2", productId: "a", category: "kava" }).data).toEqual({ type: "save", eventId: "x2", productId: "a" });
    expect(shoppingEventSchema.safeParse({ type: "note", eventId: "x3", text: "rad imam kavo" }).success).toBe(false);
  });
});

describe("no sensitive inference", () => {
  const sensitive = products.filter(isSensitiveProduct).slice(0, 5);

  it("children's products teach nothing (no category, brand, variant or product preference)", () => {
    expect(sensitive.length).toBeGreaterThan(0);
    const p = enabled();
    for (const s of sensitive) applyEvent(p, save(s.id), RELEASE_NOW);
    applyEvent(p, chat(["otroska-hrana"], sensitive.map((s) => s.id)), RELEASE_NOW);
    applyEvent(p, browse("otroci"), RELEASE_NOW);
    expect(Object.keys(p.prefs)).toEqual([]);
    expect(p.stats.sensitiveSkipped).toBeGreaterThan(0);
  });

  it("dietary and price sensitivity are never inferred, only stated explicitly", () => {
    const p = enabled();
    for (const prod of products.slice(0, 120)) applyEvent(p, save(prod.id), RELEASE_NOW);
    const kinds = new Set(Object.values(p.prefs).map((x) => x.kind));
    expect(kinds.has("dietary")).toBe(false);
    expect(kinds.has("priceSensitivity")).toBe(false);
    expect(applyStated(p, { kind: "dietary", value: "brez-glutena", polarity: "like" }, RELEASE_NOW)).toBe(true);
    expect(p.prefs[prefKey("dietary", "brez-glutena")].source).toBe("explicit");
  });

  it("the stored preference schema has no free text or demographic kinds", () => {
    const p = enabled();
    for (const prod of products) applyEvent(p, save(prod.id), RELEASE_NOW);
    for (const pref of Object.values(p.prefs)) {
      expect(["category", "brand", "variant", "packSize", "product", "discountInterest"]).toContain(pref.kind);
    }
  });
});

describe("explicit settings", () => {
  it("explicit preferences win over inferred evidence and do not decay", () => {
    const p = enabled();
    applyStated(p, { kind: "category", value: "kava", polarity: "dislike" }, RELEASE_NOW);
    for (const k of kava.slice(0, 3)) applyEvent(p, save(k.id), RELEASE_NOW);
    expect(cat(p, "kava").polarity).toBe("dislike");
    expect(confidence(cat(p, "kava"), at(300))).toBe(1);
  });

  it("clearInferred keeps explicit settings and drops inferred ones", () => {
    const p = enabled();
    applyStated(p, { kind: "brand", value: "barcaffè", polarity: "like" }, RELEASE_NOW);
    applyEvent(p, save(kava[0].id), RELEASE_NOW);
    clearInferred(p);
    expect(Object.values(p.prefs).every((x) => x.source === "explicit")).toBe(true);
    expect(p.prefs[prefKey("brand", "Barcaffè")]).toBeDefined();
  });

  it("unknown categories/brands are rejected", () => {
    const p = enabled();
    expect(applyStated(p, { kind: "category", value: "ni-kategorija", polarity: "like" }, RELEASE_NOW)).toBe(false);
    expect(applyStated(p, { kind: "brand", value: "Neobstojeca znamka", polarity: "like" }, RELEASE_NOW)).toBe(false);
  });
});
