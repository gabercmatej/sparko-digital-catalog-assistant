/**
 * Lead 4 wave 2: ranker quality rules (live dataset): novelty, category-scoped brand affinity, a stated diet as a
 * tie-break (never an interest of its own), adjacent exploration, and the explicit request still overriding all of it.
 */
import { describe, expect, it } from "vitest";
import { getProduct } from "@/lib/catalog";
import { applyEvent, applyStated } from "@/lib/personalization/learn";
import { RANK_WEIGHTS, rankRecommendations, scoreProduct } from "@/lib/personalization/rank";
import { newProfile, type Profile, type ShoppingEvent } from "@/lib/personalization/schema";
import { areCategoriesRelated } from "@/lib/recommendations";
import { at, browse, chat, currentIn, RELEASE_NOW, save } from "./helpers/personalization";

function user(events: [number, ShoppingEvent][], stated: Parameters<typeof applyStated>[1][] = []): Profile {
  const p: Profile = { ...newProfile("synthetic-w2", at(-10)), enabled: true };
  for (const s of stated) applyStated(p, s, at(-10));
  for (const [d, e] of events) applyEvent(p, e, at(d));
  return p;
}
const kava = currentIn("kava");
const ident = (id: string) => getProduct(id)!.identityKey;

describe("novelty", () => {
  const saved = kava.slice(0, 3);
  const profile = () => user([[-2, chat(["kava"])], [-1, browse("kava")], ...saved.map((p): [number, ShoppingEvent] => [0, save(p.id)])]);

  it("products the profile holds as saved are not recommended again", () => {
    const keys = new Set(saved.map((p) => p.identityKey));
    const recs = rankRecommendations(profile(), { now: RELEASE_NOW, limit: 12 });
    expect(recs).toHaveLength(12);
    for (const r of recs) expect(keys.has(ident(r.productId)), r.productId).toBe(false);
    // ...but the category interest still drives the list.
    expect(recs.filter((r) => getProduct(r.productId)!.categories.includes("kava")).length).toBeGreaterThan(0);
  });

  it("an explicit request for a known product still returns it first", () => {
    const recs = rankRecommendations(profile(), { now: RELEASE_NOW, request: { productIds: [saved[0].id] } });
    expect(recs[0].productId).toBe(saved[0].id);
    expect(recs[0].reasonCode).toBe("explicit_request");
  });

  it("with the flag OFF (disabled profile) nothing is personal and no profile data is used", () => {
    const p = profile();
    p.enabled = false;
    expect(rankRecommendations(p, { now: RELEASE_NOW }).every((r) => !r.personalized)).toBe(true);
  });
});

describe("brand affinity is category scoped", () => {
  it("a liked brand counts fully inside a liked category and at a quarter outside it", () => {
    // A brand with current products in kava and in another, unrelated primary category.
    const brands = new Map<string, { inKava?: string; outside?: string }>();
    for (const p of kava) if (p.brand) brands.set(p.brand, { ...brands.get(p.brand), inKava: p.id });
    let pair: { brand: string; inKava: string; outside: string } | null = null;
    for (const [brand, b] of brands) {
      for (const cat of ["zita", "sladkarije", "pijace", "mlecni-izdelki", "slascice", "sladko"]) {
        const other = currentIn(cat).find((p) => p.brand === brand && !p.categories.includes("kava"));
        if (other && b.inKava) pair = { brand, inKava: b.inKava, outside: other.id };
        if (pair) break;
      }
      if (pair) break;
    }
    expect(pair, "a brand with products in kava and in another category").toBeTruthy();
    const profile = user([], [{ kind: "category", value: "kava", polarity: "like" }, { kind: "brand", value: pair!.brand, polarity: "like" }]);
    const inside = scoreProduct(profile, pair!.inKava, RELEASE_NOW)!;
    const outside = scoreProduct(profile, pair!.outside, RELEASE_NOW)!;
    expect(inside.brandBoost).toBeCloseTo(RANK_WEIGHTS.brand, 5);
    expect(outside.brandBoost).toBeCloseTo(RANK_WEIGHTS.brand * RANK_WEIGHTS.brandOutOfScope, 5);
    // A brand-only profile (no liked category) keeps the full brand weight everywhere.
    const brandOnly = user([], [{ kind: "brand", value: pair!.brand, polarity: "like" }]);
    expect(scoreProduct(brandOnly, pair!.outside, RELEASE_NOW)!.brandBoost).toBeCloseTo(RANK_WEIGHTS.brand, 5);
  });
});

describe("a stated diet is a filter plus a tie-break, not an interest", () => {
  it("a fruit and vegetable lover who is vegan gets fruit and vegetables first, not printed-vegan sweets", () => {
    const sadje = currentIn("sadje");
    const zelenjava = currentIn("zelenjava");
    const profile = user(
      [
        [-3, chat(["sadje"])],
        [-2, browse("sadje")],
        [-1, browse("zelenjava")],
        [-1, save(sadje[0].id)],
        [0, save(zelenjava[0].id)],
      ],
      [{ kind: "dietary", value: "vegansko", polarity: "like" }],
    );
    const recs = rankRecommendations(profile, { now: RELEASE_NOW, limit: 6 });
    const top = recs.filter((r) => r.personalized).slice(0, 3);
    expect(top.length).toBe(3);
    for (const r of top) expect(getProduct(r.productId)!.categories.some((c) => c === "sadje" || c === "zelenjava"), r.productId).toBe(true);
  });

  it("the printed-diet bonus never exceeds the tie-break weight", () => {
    const profile = user([], [{ kind: "dietary", value: "vegansko", polarity: "like" }]);
    for (const p of currentIn("sladkarije").slice(0, 40)) {
      const s = scoreProduct(profile, p.id, RELEASE_NOW);
      if (s) expect(s.personal).toBeLessThanOrEqual(RANK_WEIGHTS.dietary);
    }
  });
});

describe("exploration", () => {
  it("the exploration slot prefers a category related to the user's interests over an unrelated bargain", () => {
    const profile = user([[-3, chat(["kava"])], [-2, browse("kava")], [-1, browse("kava")], [0, save(kava[3].id)]]);
    const recs = rankRecommendations(profile, { now: RELEASE_NOW, limit: 6 });
    const explore = recs.filter((r) => !r.personalized);
    expect(explore.length).toBeGreaterThanOrEqual(1);
    const liked = Object.values(profile.prefs).filter((p) => p.kind === "category" && p.polarity === "like").map((p) => p.value);
    const adjacent = explore.filter((r) => {
      const primary = getProduct(r.productId)!.categories[0];
      return liked.some((c) => areCategoriesRelated(c, primary));
    });
    expect(adjacent.length, explore.map((r) => r.productId).join(", ")).toBeGreaterThanOrEqual(1);
  });

  it("the cold start is unchanged: editorial/discount order, nothing personal", () => {
    const recs = rankRecommendations(null, { now: RELEASE_NOW, limit: 6 });
    expect(recs).toHaveLength(6);
    expect(recs.every((r) => !r.personalized)).toBe(true);
  });
});
