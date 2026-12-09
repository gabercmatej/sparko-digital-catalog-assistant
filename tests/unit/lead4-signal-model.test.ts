/**
 * Lead 4 (S8): the weighted signal model in learn.ts. Pure functions over an in-memory profile; no store, no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { products } from "@/lib/catalog";
import {
  CONFIDENT,
  DISLIKE_TTL_DAYS,
  FACET_FACTORS,
  HALF_LIFE_DAYS,
  LONG_TTL_DAYS,
  REJECT_TTL_DAYS,
  SIGNAL_WEIGHTS,
  TEMP_TTL_DAYS,
  applyEvent,
  applyStated,
  compactToFit,
  confidence,
  decayedScore,
  isActivePref,
  isExpired,
  prune,
} from "@/lib/personalization/learn";
import { EXPLICIT_ONLY_KINDS, SENSITIVE_CATEGORIES, isSensitiveProduct } from "@/lib/personalization/policy";
import { rankRecommendations } from "@/lib/personalization/rank";
import { ReasonCode, reasonText } from "@/lib/personalization/reasons";
import { SIGNAL_TYPES, newProfile, prefKey, shoppingEventSchema, type Pref, type Profile, type ShoppingEvent } from "@/lib/personalization/schema";
import { MAX_PROFILE_BYTES } from "@/lib/personalization/store";
import type { Product } from "@/lib/types";

const DAY = 86_400_000;
const T0 = new Date("2026-10-28T10:00:00Z");
const at = (d: number, h = 0) => new Date(T0.getTime() + d * DAY + h * 3_600_000);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useFakeTimers({ toFake: ["Date"] });
});

let seq = 0;
const eid = (t: string) => `${t}:${++seq}`;
const ev = {
  save: (p: Product): ShoppingEvent => ({ type: "save", eventId: eid("s"), productId: p.id }),
  unsave: (p: Product): ShoppingEvent => ({ type: "unsave", eventId: eid("u"), productId: p.id }),
  like: (p: Product): ShoppingEvent => ({ type: "like", eventId: eid("l"), productId: p.id }),
  dislike: (p: Product): ShoppingEvent => ({ type: "dislike", eventId: eid("d"), productId: p.id }),
  view: (p: Product): ShoppingEvent => ({ type: "view", eventId: eid("v"), productId: p.id }),
  rejected: (p: Product): ShoppingEvent => ({ type: "rec_rejected", eventId: eid("rj"), productId: p.id }),
  accepted: (p: Product): ShoppingEvent => ({ type: "rec_accepted", eventId: eid("ra"), productId: p.id }),
};

const fresh = (): Profile => {
  const p = newProfile("acc-signal", T0);
  p.enabled = true;
  p.consentAt = T0.toISOString();
  return p;
};
const cat = (p: Product) => prefKey("category", p.categories[0]);
const brandKey = (p: Product) => prefKey("brand", p.brand!);

// A plain, non-sensitive product with a brand, a primary category and no secondary categories (clean arithmetic).
const plain = products.find((p) => !isSensitiveProduct(p) && p.brand && p.categories.length === 1)!;
const plainTwin = products.find((p) => p.id !== plain.id && !isSensitiveProduct(p) && p.brand && p.categories.length === 1 && p.categories[0] === plain.categories[0] && p.brand !== plain.brand);
const sensitive = products.filter(isSensitiveProduct);

describe("fixtures", () => {
  it("has a plain product and sensitive products in the v3.1 data", () => {
    expect(plain).toBeTruthy();
    expect(sensitive.length).toBeGreaterThan(0);
    expect(plain.categories.every((c) => !SENSITIVE_CATEGORIES.has(c))).toBe(true);
  });
});

describe("confidence growth and saturation", () => {
  it("one interaction stays below CONFIDENT, two independent days reach it, and it saturates below 1", () => {
    const p = fresh();
    const conf: number[] = [];
    for (let d = 0; d < 40; d++) {
      applyEvent(p, ev.save(plain), at(d));
      conf.push(confidence(p.prefs[cat(plain)], at(d)));
    }
    expect(applyEvent(fresh(), ev.save(plain), at(0))).toBe("applied");
    expect(conf[0]).toBeLessThan(CONFIDENT);
    expect(conf[1]).toBeGreaterThanOrEqual(CONFIDENT);
    for (let i = 1; i < conf.length; i++) expect(conf[i]).toBeGreaterThanOrEqual(conf[i - 1]);
    expect(conf[conf.length - 1]).toBeLessThan(1);
    const early = conf[5] - conf[4];
    const late = conf[39] - conf[38];
    expect(late).toBeLessThan(early); // diminishing returns
    expect(late).toBeLessThan(0.01);
  });

  it("an explicit preference has confidence 1 and does not decay", () => {
    const p = fresh();
    applyStated(p, { kind: "category", value: plain.categories[0], polarity: "like" }, T0);
    const pref = p.prefs[cat(plain)];
    expect(confidence(pref, at(400))).toBe(1);
    expect(decayedScore(pref, at(400))).toBe(pref.score);
  });
});

describe("recency decay", () => {
  it("HALF_LIFE_DAYS halves the score; two half-lives quarter it", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    const pref = p.prefs[cat(plain)];
    expect(decayedScore(pref, T0)).toBeCloseTo(SIGNAL_WEIGHTS.save * FACET_FACTORS.primaryCategory, 5);
    expect(decayedScore(pref, at(HALF_LIFE_DAYS))).toBeCloseTo(pref.score / 2, 3);
    expect(decayedScore(pref, at(2 * HALF_LIFE_DAYS))).toBeCloseTo(pref.score / 4, 3);
    expect(confidence(pref, at(HALF_LIFE_DAYS))).toBeLessThan(confidence(pref, T0));
  });

  it("new evidence is added on top of the decayed (not the stale) score", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    applyEvent(p, ev.save(plain), at(HALF_LIFE_DAYS));
    expect(p.prefs[cat(plain)].score).toBeCloseTo(3 / 2 + 3, 3);
  });
});

describe("same-day damping", () => {
  const harmonic = (w: number, n: number) => {
    let s = w;
    for (let k = 1; k < n; k++) s += w / (1 + k);
    return s;
  };
  const N = 5;
  const damped: [string, (i: number) => ShoppingEvent, number][] = [
    ["view", () => ev.view(plain), SIGNAL_WEIGHTS.view],
    ["search", () => ({ type: "search", eventId: eid("se"), categories: [plain.categories[0]] }), SIGNAL_WEIGHTS.search],
    ["category_browse", () => ({ type: "category_browse", eventId: eid("cb"), category: plain.categories[0] }), SIGNAL_WEIGHTS.category_browse],
    ["chat_request", () => ({ type: "chat_request", eventId: eid("ch"), categories: [plain.categories[0]] }), SIGNAL_WEIGHTS.chat_request],
    ["compare", () => ({ type: "compare", eventId: eid("cm"), productIds: [plain.id, plainTwin?.id ?? plain.id] }), SIGNAL_WEIGHTS.compare],
  ];
  it.each(damped)("%s repeats on one day add less each time (1/(1+n))", (_n, mk, w) => {
    const p = fresh();
    for (let i = 0; i < N; i++) applyEvent(p, mk(i), at(0));
    const got = p.prefs[cat(plain)].score;
    expect(got).toBeCloseTo(harmonic(w, N), 3);
    expect(got).toBeLessThan(w * N);
  });

  it("the same repeat on the next day is not damped", () => {
    const q = fresh();
    applyEvent(q, ev.view(plain), at(0));
    applyEvent(q, ev.view(plain), at(1));
    const decayedFirst = SIGNAL_WEIGHTS.view * Math.pow(0.5, 1 / HALF_LIFE_DAYS);
    expect(q.prefs[cat(plain)].score).toBeCloseTo(decayedFirst + SIGNAL_WEIGHTS.view, 3);
    expect(q.prefs[cat(plain)].dayCount).toBe(1);
  });

  it("save is not damped on the same day", () => {
    const p = fresh();
    for (let i = 0; i < 3; i++) applyEvent(p, { type: "save", eventId: eid("sv"), productId: plain.id }, at(0));
    expect(p.prefs[cat(plain)].score).toBeCloseTo(9, 3);
  });
});

describe("TTLs", () => {
  it("a single-day preference is temporary (TEMP_TTL_DAYS) and gets pruned after it", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    const pref = p.prefs[cat(plain)];
    expect(Date.parse(pref.expiresAt!) - T0.getTime()).toBe(TEMP_TTL_DAYS * DAY);
    expect(isExpired(pref, at(TEMP_TTL_DAYS - 0.01))).toBe(false);
    expect(isExpired(pref, at(TEMP_TTL_DAYS))).toBe(true);
    expect(isActivePref(pref, at(TEMP_TTL_DAYS))).toBe(false);
    prune(p, at(TEMP_TTL_DAYS + 1));
    expect(p.prefs[cat(plain)]).toBeUndefined();
  });

  it("support on two distinct days makes it long-term (LONG_TTL_DAYS)", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    applyEvent(p, ev.save(plain), at(1));
    const pref = p.prefs[cat(plain)];
    expect(Date.parse(pref.expiresAt!) - at(1).getTime()).toBe(LONG_TTL_DAYS * DAY);
    expect(isExpired(pref, at(1 + TEMP_TTL_DAYS + 1))).toBe(false);
    expect(TEMP_TTL_DAYS).toBeLessThan(LONG_TTL_DAYS);
  });

  it("two same-day events stay temporary", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), at(0, 0));
    applyEvent(p, ev.save(plain), at(0, 2));
    expect(Date.parse(p.prefs[cat(plain)].expiresAt!) - at(0, 2).getTime()).toBe(TEMP_TTL_DAYS * DAY);
  });

  it("dislike and rec_rejected store an explicit rejection with DISLIKE_TTL_DAYS / REJECT_TTL_DAYS", () => {
    const d = fresh();
    applyEvent(d, ev.dislike(plain), T0);
    const r = fresh();
    applyEvent(r, ev.rejected(plain), T0);
    const dp = d.prefs[prefKey("rejected", plain.identityKey)];
    const rp = r.prefs[prefKey("rejected", plain.identityKey)];
    expect(dp.source).toBe("explicit");
    expect(dp.polarity).toBe("dislike");
    expect(Date.parse(dp.expiresAt!) - T0.getTime()).toBe(DISLIKE_TTL_DAYS * DAY);
    expect(Date.parse(rp.expiresAt!) - T0.getTime()).toBe(REJECT_TTL_DAYS * DAY);
    expect(REJECT_TTL_DAYS).toBeLessThan(DISLIKE_TTL_DAYS);
    expect(isActivePref(rp, at(REJECT_TTL_DAYS - 1))).toBe(true);
    expect(isActivePref(rp, at(REJECT_TTL_DAYS))).toBe(false);
    expect(isActivePref(dp, at(REJECT_TTL_DAYS))).toBe(true);
    expect(isActivePref(dp, at(DISLIKE_TTL_DAYS))).toBe(false);
  });
});

describe("negative signals", () => {
  it("unsave lowers an existing inferred preference and never creates a dislike", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    const before = p.prefs[cat(plain)].score;
    applyEvent(p, ev.unsave(plain), T0);
    expect(p.prefs[cat(plain)].score).toBeCloseTo(before + SIGNAL_WEIGHTS.unsave, 3);
    expect(p.prefs[cat(plain)].score).toBeLessThan(before);
    applyEvent(p, ev.unsave(plain), T0);
    applyEvent(p, ev.unsave(plain), T0);
    expect(p.prefs[cat(plain)]).toBeUndefined(); // fell below MIN_SCORE and was dropped
    expect(Object.values(p.prefs).some((x) => x.polarity === "dislike")).toBe(false);
  });

  it("unsave without prior evidence creates nothing", () => {
    const p = fresh();
    applyEvent(p, ev.unsave(plain), T0);
    expect(Object.keys(p.prefs)).toHaveLength(0);
  });

  it("dislike rejects the product, drops its product/useful prefs and weakens the brand", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    applyEvent(p, ev.accepted(plain), T0);
    const brandBefore = p.prefs[brandKey(plain)].score;
    expect(p.prefs[prefKey("product", plain.identityKey)]).toBeDefined();
    expect(p.prefs[prefKey("useful", plain.identityKey)]).toBeDefined();
    applyEvent(p, ev.dislike(plain), T0);
    expect(p.prefs[prefKey("product", plain.identityKey)]).toBeUndefined();
    expect(p.prefs[prefKey("useful", plain.identityKey)]).toBeUndefined();
    expect(p.prefs[prefKey("rejected", plain.identityKey)].polarity).toBe("dislike");
    expect(p.prefs[brandKey(plain)]?.score ?? 0).toBeLessThan(brandBefore);
  });

  it("rec_rejected rejects the product but leaves other inferred prefs alone", () => {
    const p = fresh();
    applyEvent(p, ev.save(plain), T0);
    const catBefore = p.prefs[cat(plain)].score;
    const brandBefore = p.prefs[brandKey(plain)].score;
    applyEvent(p, ev.rejected(plain), T0);
    expect(p.prefs[prefKey("rejected", plain.identityKey)]).toBeDefined();
    expect(p.prefs[prefKey("product", plain.identityKey)]).toBeUndefined();
    expect(p.prefs[cat(plain)].score).toBe(catBefore);
    expect(p.prefs[brandKey(plain)].score).toBe(brandBefore);
  });

  it("a negative signal never overrides an explicit preference", () => {
    const p = fresh();
    applyStated(p, { kind: "brand", value: plain.brand!, polarity: "like" }, T0);
    const before = JSON.stringify(p.prefs[brandKey(plain)]);
    applyEvent(p, ev.dislike(plain), at(1));
    expect(JSON.stringify(p.prefs[brandKey(plain)])).toBe(before);
  });
});

describe("sensitive products", () => {
  const events: [string, (x: Product) => ShoppingEvent][] = [
    ["save", ev.save],
    ["like", ev.like],
    ["view", ev.view],
    ["rec_accepted", ev.accepted],
    ["chat_request", (x) => ({ type: "chat_request", eventId: eid("c"), productIds: [x.id] })],
    ["search", (x) => ({ type: "search", eventId: eid("c"), productIds: [x.id] })],
    ["compare", (x) => ({ type: "compare", eventId: eid("c"), productIds: [x.id, x.id] })],
  ];
  it.each(events)("%s on every sensitive product creates no inferred preference", (_n, mk) => {
    for (const s of sensitive) {
      const p = fresh();
      applyEvent(p, mk(s), T0);
      expect(Object.values(p.prefs).filter((x) => x.source === "inferred" && x.kind !== "useful")).toEqual([]);
      for (const x of Object.values(p.prefs)) {
        if (x.kind === "category") expect(SENSITIVE_CATEGORIES.has(x.value)).toBe(false);
      }
    }
  });

  it("counts skipped sensitive interactions", () => {
    const p = fresh();
    applyEvent(p, ev.save(sensitive[0]), T0);
    expect(p.stats.sensitiveSkipped).toBe(1);
  });

  it("sensitive category slugs cannot be learned from chat/search/browse", () => {
    for (const c of SENSITIVE_CATEGORIES) {
      const p = fresh();
      applyEvent(p, { type: "chat_request", eventId: eid("c"), categories: [c] }, T0);
      applyEvent(p, { type: "search", eventId: eid("c"), categories: [c] }, T0);
      applyEvent(p, { type: "category_browse", eventId: eid("c"), category: c }, T0);
      expect(Object.keys(p.prefs)).toHaveLength(0);
    }
  });
});

describe("explicit-only kinds", () => {
  it("dietary and priceSensitivity are the explicit-only kinds", () => {
    expect([...EXPLICIT_ONLY_KINDS].sort()).toEqual(["dietary", "priceSensitivity"]);
  });

  it("are never inferred from any event type over the whole catalog", () => {
    const p = fresh();
    let i = 0;
    for (const prod of products) {
      const now = at(Math.floor(i++ / 40));
      for (const e of [ev.save(prod), ev.view(prod), ev.like(prod), ev.accepted(prod), ev.unsave(prod)]) applyEvent(p, e, now);
      applyEvent(p, { type: "chat_request", eventId: eid("c"), productIds: [prod.id], categories: prod.categories.slice(0, 1) }, now);
    }
    const kinds = new Set(Object.values(p.prefs).map((x) => x.kind));
    for (const k of EXPLICIT_ONLY_KINDS) expect(kinds.has(k as never)).toBe(false);
    expect(Object.values(p.prefs).some((x) => x.source === "inferred")).toBe(true);
  });

  it("only the explicit stated_preference path can set them", () => {
    const p = fresh();
    expect(applyStated(p, { kind: "dietary", value: "brez-glutena", polarity: "like" }, T0)).toBe(true);
    expect(applyStated(p, { kind: "priceSensitivity", value: "varcno", polarity: "like" }, T0)).toBe(true);
    for (const x of Object.values(p.prefs)) expect(x.source).toBe("explicit");
  });
});

describe("saved is not purchased", () => {
  const CODES: ReasonCode[] = [
    "explicit_request", "explicit_preference", "frequent_search_category", "saved_category", "recent_interest", "preferred_brand",
    "related_saved", "discount", "cheaper_alternative", "saved_now_discounted", "back_in_catalog", "preferred_brand_new",
    "new_in_catalog", "editorial", "exploration",
  ];
  const PURCHASE = /\bkup(i|il|ila|ili|ujes|uješ|ujete|ljen\w*|ovan\w*)\b|nakup|nakupil|purchas|bought|\bbuy|\border/i;

  it("the signal vocabulary has no purchase signal", () => {
    expect([...SIGNAL_TYPES].sort()).toEqual(
      ["category_browse", "chat_request", "compare", "dislike", "like", "rec_accepted", "rec_rejected", "save", "search", "stated_preference", "unsave", "view"].sort(),
    );
    for (const s of SIGNAL_TYPES) expect(s).not.toMatch(/purchas|buy|bought|kup|order|checkout/i);
    for (const k of Object.keys(SIGNAL_WEIGHTS)) expect(k).not.toMatch(/purchas|buy|bought|kup|order/i);
  });

  it("the code list in this test matches the ReasonCode union in reasons.ts", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/lib/personalization/reasons.ts", "utf8");
    const block = src.slice(src.indexOf("export type ReasonCode"), src.indexOf(";", src.indexOf("export type ReasonCode")));
    const declared = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    expect(new Set(declared)).toEqual(new Set(CODES));
  });

  it("no reason text claims a purchase", () => {
    const args = [{}, { category: plain.categories[0], brand: plain.brand!, percent: 25, catalogTitle: "Katalog 44/26", text: plain.name }];
    for (const code of CODES) {
      for (const a of args) {
        const t = reasonText(code, a);
        expect(t.length).toBeGreaterThan(0);
        expect(t, `${code}: ${t}`).not.toMatch(PURCHASE);
      }
    }
  });
});

describe("no raw conversation or search text is stored", () => {
  const SECRET = "SECRET-QUERY-xyzzy-moja-druzina-ima-alergijo";

  it("the event schema accepts only ids and slugs and strips free-text fields", () => {
    for (const type of ["chat_request", "search"] as const) {
      const parsed = shoppingEventSchema.parse({ type, eventId: eid("t"), categories: [plain.categories[0]], productIds: [plain.id], text: SECRET, query: SECRET, message: SECRET, history: [SECRET] });
      expect(JSON.stringify(parsed)).not.toContain(SECRET);
      expect(Object.keys(parsed).sort()).toEqual(["categories", "eventId", "productIds", "type"]);
    }
    expect(shoppingEventSchema.safeParse({ type: "search", eventId: eid("t"), categories: [SECRET] }).success).toBe(false);
  });

  it("applying chat_request/search events (even with stray text fields) leaves no text in the profile", () => {
    const p = fresh();
    const stray = (e: object) => ({ ...e, text: SECRET, query: SECRET, message: SECRET }) as unknown as ShoppingEvent;
    applyEvent(p, stray({ type: "chat_request", eventId: eid("c"), categories: [plain.categories[0]], productIds: [plain.id] }), T0);
    applyEvent(p, stray({ type: "search", eventId: eid("s"), categories: [plain.categories[0]] }), T0);
    applyEvent(p, shoppingEventSchema.parse(stray({ type: "chat_request", eventId: eid("c2"), productIds: [plain.id] })), at(1));
    expect(Object.keys(p.prefs).length).toBeGreaterThan(0);
    const json = JSON.stringify(p);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain("xyzzy");
    // everything stored is a catalog fact or a bounded counter
    for (const x of Object.values(p.prefs)) expect(x.sourceTypes.every((s) => (SIGNAL_TYPES as readonly string[]).includes(s))).toBe(true);
  });
});

describe("no network in learning and ranking", () => {
  it("makes zero fetch calls", () => {
    const f = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", f);
    const p = fresh();
    for (const prod of products.slice(0, 60)) {
      applyEvent(p, ev.save(prod), T0);
      applyEvent(p, ev.view(prod), at(1));
    }
    prune(p, at(2));
    compactToFit(p, at(2), MAX_PROFILE_BYTES);
    rankRecommendations(p, { now: at(2), limit: 6 });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("profile size bound", () => {
  it("stays under MAX_PROFILE_BYTES after 2000 random events", () => {
    let s = 123456789;
    const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
    const p = fresh();
    const cats = [...new Set(products.flatMap((x) => x.categories))];
    for (let i = 0; i < 2000; i++) {
      const now = at(Math.floor(i / 10), i % 10); // 10 events a day, 200 days
      const prod = pick(products);
      const r = rnd();
      const e: ShoppingEvent =
        r < 0.2 ? ev.save(prod)
        : r < 0.3 ? ev.view(prod)
        : r < 0.4 ? ev.like(prod)
        : r < 0.5 ? ev.unsave(prod)
        : r < 0.55 ? ev.dislike(prod)
        : r < 0.6 ? ev.rejected(prod)
        : r < 0.7 ? ev.accepted(prod)
        : r < 0.8 ? { type: "chat_request", eventId: eid("c"), productIds: [prod.id], categories: [pick(cats)] }
        : r < 0.9 ? { type: "search", eventId: eid("c"), categories: [pick(cats)] }
        : { type: "category_browse", eventId: eid("c"), category: pick(cats) };
      applyEvent(p, e, now);
      if (i % 25 === 0) prune(p, now);
      const json = compactToFit(p, now, MAX_PROFILE_BYTES);
      expect(json, `event ${i}`).not.toBeNull();
      expect(json!.length).toBeLessThanOrEqual(MAX_PROFILE_BYTES);
    }
    expect(JSON.stringify(p).length).toBeLessThanOrEqual(MAX_PROFILE_BYTES);
    expect(p.stats.applied).toBeGreaterThan(1000);
  });
});
