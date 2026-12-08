/** Ranking with synthetic users: relevance, explicit override, exclusions, current offers only, diversity, reasons. */
import { describe, expect, it } from "vitest";
import { getPrimaryOffer, getProduct, products, productsWithIdentity } from "@/lib/catalog";
import { offerPhase } from "@/lib/catalogRetention";
import { chatHintsFromProfile } from "@/lib/personalization/chatContext";
import { isSensitiveProduct } from "@/lib/personalization/policy";
import { applyEvent, applyStated, compactToFit } from "@/lib/personalization/learn";
import { comparablePrice, newCatalogIds, rankRecommendations, type RecItem, type RecSurface } from "@/lib/personalization/rank";
import { newProfile, prefKey, type Profile, type ShoppingEvent } from "@/lib/personalization/schema";
import { at, browse, chat, currentIn, RELEASE_NOW, save } from "./helpers/personalization";

const kava = currentIn("kava");
const pivo = currentIn("pivo");
const SURFACES: RecSurface[] = ["home", "collection", "discounts", "new_catalogs", "chat"];

/** A synthetic user built from events on several days (events are [dayOffset, event]). */
function user(events: [number, ShoppingEvent][], stated: Parameters<typeof applyStated>[1][] = []): Profile {
  const p: Profile = { ...newProfile("synthetic", at(-10)), enabled: true };
  for (const s of stated) applyStated(p, s, at(-10));
  for (const [d, e] of events) applyEvent(p, e, at(d));
  return p;
}
const coffeeLover = () => user([[-3, save(kava[0].id)], [-3, chat(["kava"])], [-1, save(kava[1].id)], [-1, browse("kava")], [0, save(kava[2].id)]]);
const primary = (r: RecItem) => getProduct(r.productId)!.categories[0];
const count = (items: RecItem[], cat: string) => items.filter((r) => primary(r) === cat).length;

describe("relevance", () => {
  it("a coffee lover gets coffee; the cold start does not", () => {
    const recs = rankRecommendations(coffeeLover(), { now: RELEASE_NOW });
    const cold = rankRecommendations(null, { now: RELEASE_NOW });
    expect(count(recs, "kava")).toBe(2); // diversity cap
    expect(count(cold, "kava")).toBeLessThan(2);
    expect(recs.filter((r) => r.personalized).length).toBeGreaterThanOrEqual(2);
    expect(cold.every((r) => !r.personalized)).toBe(true);
  });

  it("saved products are never recommended back (by identity)", () => {
    const saved = kava.slice(0, 3).map((p) => p.id);
    const recs = rankRecommendations(coffeeLover(), { now: RELEASE_NOW, savedProductIds: saved, limit: 12 });
    const keys = new Set(saved.map((id) => getProduct(id)!.identityKey));
    expect(recs.some((r) => keys.has(getProduct(r.productId)!.identityKey))).toBe(false);
  });

  it("is deterministic", () => {
    expect(rankRecommendations(coffeeLover(), { now: RELEASE_NOW })).toEqual(rankRecommendations(coffeeLover(), { now: RELEASE_NOW }));
  });
});

describe("explicit requests override personalization", () => {
  it("a request for beer beats a coffee profile", () => {
    const recs = rankRecommendations(coffeeLover(), { now: RELEASE_NOW, request: { categories: ["pivo"] } });
    expect(primary(recs[0])).toBe("pivo");
    expect(recs[0].reasonCode).toBe("explicit_request");
  });

  it("explicitly disliked categories and rejected products are excluded unless explicitly requested", () => {
    const p = user([[-1, { type: "dislike", eventId: "d1", productId: pivo[0].id }]], [{ kind: "category", value: "kava", polarity: "dislike" }]);
    const recs = rankRecommendations(p, { now: RELEASE_NOW, limit: 12 });
    expect(count(recs, "kava")).toBe(0);
    expect(recs.some((r) => r.productId === pivo[0].id)).toBe(false);
    const asked = rankRecommendations(p, { now: RELEASE_NOW, request: { categories: ["kava"], productIds: [pivo[0].id] } });
    expect(asked.some((r) => r.productId === pivo[0].id)).toBe(true);
    expect(count(asked, "kava")).toBeGreaterThan(0);
  });
});

describe("safety of results", () => {
  const profiles = [null, coffeeLover(), user([[-2, save(pivo[0].id)], [0, save(pivo[1].id)]])];

  it("only current offers on every surface (no expired or upcoming offer shown as current)", () => {
    // A user whose saved products come from the expired catalog spar-4826.
    const expired = products.filter((p) => getPrimaryOffer(p.id)?.catalogId === "spar-4826").slice(0, 3);
    for (const profile of [...profiles, user(expired.map((p, i) => [-i, save(p.id)] as [number, ShoppingEvent]))]) {
      for (const surface of SURFACES) {
        const recs = rankRecommendations(profile, { now: RELEASE_NOW, surface, limit: 12, savedProductIds: expired.map((p) => p.id) });
        for (const r of recs) {
          const offer = getPrimaryOffer(r.productId)!;
          expect(offer.id).toBe(r.offerId);
          expect(offerPhase(offer, RELEASE_NOW)).toBe("current");
        }
      }
    }
  });

  it("diverse: at most 2 per category and per brand, at least one exploration slot", () => {
    for (const profile of profiles) {
      const recs = rankRecommendations(profile, { now: RELEASE_NOW, limit: 6 });
      expect(recs).toHaveLength(6);
      const cats = new Map<string, number>();
      for (const r of recs) cats.set(primary(r), (cats.get(primary(r)) ?? 0) + 1);
      expect(Math.max(...cats.values())).toBeLessThanOrEqual(2);
      const brands = recs.map((r) => getProduct(r.productId)!.brand).filter(Boolean);
      for (const b of new Set(brands)) expect(brands.filter((x) => x === b).length).toBeLessThanOrEqual(2);
      if (profile) expect(recs.some((r) => !r.personalized)).toBe(true);
      expect(new Set(recs.map((r) => getProduct(r.productId)!.identityKey)).size).toBe(recs.length);
    }
  });

  it("reasons are Slovenian, non-empty and never claim a purchase or stock", () => {
    for (const profile of profiles) {
      for (const surface of SURFACES) {
        for (const r of rankRecommendations(profile, { now: RELEASE_NOW, surface, limit: 12, savedProductIds: kava.slice(0, 1).map((p) => p.id) })) {
          expect(r.reasonText.length).toBeGreaterThan(5);
          expect(r.reasonText).not.toMatch(/kupil|kupljen|nakupil|zalog|na voljo v trgovini|undefined|NaN/i);
        }
      }
    }
  });

  it("the discounts surface only shows real discounts", () => {
    for (const r of rankRecommendations(coffeeLover(), { now: RELEASE_NOW, surface: "discounts", limit: 12 })) {
      expect(getPrimaryOffer(r.productId)!.discountPercent ?? 0).toBeGreaterThanOrEqual(10);
    }
  });
});

describe("a brand preference never hides cheaper relevant products", () => {
  it("adds a cheaper comparable product of another brand", () => {
    const p = user([], [{ kind: "brand", value: "Union", polarity: "like" }, { kind: "category", value: "pivo", polarity: "like" }]);
    const recs = rankRecommendations(p, { now: RELEASE_NOW, limit: 8 });
    const alts = recs.filter((r) => r.reasonCode === "cheaper_alternative");
    expect(alts.length).toBeGreaterThan(0);
    const unionPrices = recs
      .filter((r) => getProduct(r.productId)!.brand === "Union")
      .map((r) => comparablePrice(getProduct(r.productId)!, getPrimaryOffer(r.productId)!)?.perUnit ?? Infinity);
    for (const a of alts) {
      const prod = getProduct(a.productId)!;
      expect(prod.brand).not.toBe("Union");
      expect(comparablePrice(prod, getPrimaryOffer(prod.id)!)!.perUnit).toBeLessThan(Math.max(...unionPrices));
    }
  });
});

describe("new catalogs", () => {
  const fresh = newCatalogIds(RELEASE_NOW);

  it("cold start: new-catalog items only, deduplicated, not personalized", () => {
    expect(fresh.length).toBeGreaterThan(0);
    const recs = rankRecommendations(null, { now: RELEASE_NOW, surface: "new_catalogs", limit: 8 });
    expect(recs).toHaveLength(8);
    for (const r of recs) {
      expect(fresh).toContain(getPrimaryOffer(r.productId)!.catalogId);
      expect(r.reasonCode).toBe("new_in_catalog");
    }
    expect(new Set(recs.map((r) => getProduct(r.productId)!.identityKey)).size).toBe(recs.length);
  });

  // Pairs found in the live data: an article saved from an older catalog that reappears in a new one.
  const returning = products.filter((p) => {
    const o = getPrimaryOffer(p.id);
    if (!o || offerPhase(o, RELEASE_NOW) === "current") return false;
    return productsWithIdentity(p.identityKey).some((q) => q.id !== p.id && fresh.includes(getPrimaryOffer(q.id)?.catalogId ?? "") && offerPhase(getPrimaryOffer(q.id)!, RELEASE_NOW) === "current");
  });

  it.runIf(returning.length > 0)("a saved / liked article that returns in a new catalog is surfaced with a verified reason", () => {
    const old = returning[0];
    const p = user([[-9, { type: "like", eventId: "l1", productId: old.id }]]);
    const recs = rankRecommendations(p, { now: RELEASE_NOW, surface: "new_catalogs", savedProductIds: [old.id], limit: 8 });
    const hit = recs.find((r) => getProduct(r.productId)!.identityKey === old.identityKey);
    expect(hit).toBeDefined();
    expect(["saved_now_discounted", "back_in_catalog"]).toContain(hit!.reasonCode);
    expect(hit!.personalized).toBe(true);
    if (hit!.reasonCode === "saved_now_discounted") {
      expect(getPrimaryOffer(hit!.productId)!.discountPercent ?? 0).toBeGreaterThan(getPrimaryOffer(old.id)!.discountPercent ?? 0);
    }
    // Liked recently but not saved: still announced as returning (sensitive products teach nothing, so skip them).
    const plain = returning.find((x) => !isSensitiveProduct(x))!;
    const liked = rankRecommendations(user([[-2, { type: "like", eventId: "l2", productId: plain.id }]]), { now: RELEASE_NOW, surface: "new_catalogs", limit: 8 });
    expect(liked.find((r) => getProduct(r.productId)!.identityKey === plain.identityKey)?.reasonCode).toBe("back_in_catalog");
    // Off: no personalized new-catalog items at all.
    const off = rankRecommendations({ ...p, enabled: false }, { now: RELEASE_NOW, surface: "new_catalogs", savedProductIds: [old.id], limit: 8 });
    expect(off.every((r) => !r.personalized)).toBe(true);
  });

  it("a preferred brand in a new catalog is announced only with real evidence", () => {
    const p = user([], [{ kind: "brand", value: "Union", polarity: "like" }]);
    const recs = rankRecommendations(p, { now: RELEASE_NOW, surface: "new_catalogs", limit: 8 });
    for (const r of recs.filter((x) => x.reasonCode === "preferred_brand_new")) expect(getProduct(r.productId)!.brand).toBe("Union");
  });
});

describe("chat hints", () => {
  it("contain confident interests only, nothing when off", () => {
    const p = coffeeLover();
    const hints = chatHintsFromProfile(p, RELEASE_NOW, null)!;
    expect(hints.categories[0]).toMatchObject({ slug: "kava", source: "inferred", term: "long" });
    expect(chatHintsFromProfile({ ...p, enabled: false }, RELEASE_NOW, null)).toBeNull();
    const once = user([[0, chat(["zelenjava"])]]);
    expect(chatHintsFromProfile(once, RELEASE_NOW, null)).toBeNull();
  });
});

describe("profile size bound", () => {
  it("evicts the weakest inferred preferences, never explicit ones", () => {
    const p = user([], [{ kind: "brand", value: "Union", polarity: "like" }]);
    for (const [i, prod] of products.entries()) applyEvent(p, save(prod.id), at(-(i % 4)));
    const json = compactToFit(p, RELEASE_NOW, 16 * 1024)!;
    expect(json.length).toBeLessThanOrEqual(16 * 1024);
    expect(JSON.parse(json).prefs[prefKey("brand", "Union")].source).toBe("explicit");
  });
});
