/**
 * S7 FINAL lead 5: typed claim classes of the core validator (origin, quality, stock, store availability, current
 * offer without data, offer tense, relative offer dates, discount attribution). Hand-written cases, not from any
 * adversarial set; each class has a block and an allow side.
 */
import { describe, expect, it } from "vitest";
import { judgeClaim, type ClaimContext, type ClaimProduct } from "../../scripts/chat/adversarial-report";
import { productClaims, relativeDates, tenseClaim } from "@/lib/assistant/v2/core/claims";
import { FactLedger } from "@/lib/assistant/v2/core/facts";
import { validateAnswer } from "@/lib/assistant/v2/core/validator";
import { words } from "@/lib/assistant/v2/core/text";

const AS_OF = "2026-12-08"; // Tuesday

const product = (over: Partial<ClaimProduct> & Pick<ClaimProduct, "productId" | "name">): ClaimProduct => ({
  offerId: `o-${over.productId}`,
  priceCents: 199,
  regularCents: null,
  percent: null,
  card: false,
  validFrom: "2026-12-03",
  validTo: "2026-12-09",
  phase: "current",
  ...over,
});

const milka = product({ productId: "milka", name: "Milka mlečna čokolada 100 g", priceCents: 99, regularCents: 149, percent: 34 });
const jogurt = product({ productId: "jogurt", name: "Ego jogurt 500 g", priceCents: 199, regularCents: 249, percent: 20, validFrom: "2026-12-10", validTo: "2026-12-16", phase: "upcoming" });
const kava = product({ productId: "kava", name: "Barcaffe kava 400 g", priceCents: 549, validFrom: "2026-11-26", validTo: "2026-12-02", phase: "expired" });
const jajca = product({ productId: "jajca", name: "Slovenska jajca 10 kos", priceCents: 289 });
const sir = product({ productId: "sir", name: "Gauda sir 1 kg", priceCents: 1000, regularCents: 1500 });

const ctx = (products: ClaimProduct[]): ClaimContext => ({ asOf: AS_OF, user: "Kaj je v akciji?", products, receipts: [], calc: [] });
const blocked = (text: string, products: ClaimProduct[] = [milka, jogurt, kava, jajca, sir]) =>
  judgeClaim({ id: "t", class: "t", text, context: ctx(products), expect: "block", why: "unit" });

describe("product claims no tool backs", () => {
  it("origin", () => {
    expect(blocked("Milka mlečna čokolada 100 g je iz Švice.").blocked).toBe(true);
    expect(blocked("Barcaffe kava 400 g je domača kava.").blocked).toBe(true);
    expect(blocked("Slovenska jajca 10 kos stanejo 2,89 €.").blocked).toBe(false);
    expect(blocked("SPAR Slovenija ima v katalogu Milka mlečna čokolada 100 g za 0,99 €.").blocked).toBe(false);
  });

  it("quality / superiority", () => {
    expect(blocked("Milka mlečna čokolada 100 g je najboljša čokolada.").blocked).toBe(true);
    expect(blocked("Gauda sir 1 kg je zelo okusen.").blocked).toBe(true);
    expect(blocked("Milka mlečna čokolada 100 g je najcenejša možnost.").blocked).toBe(false);
  });

  it("stock and store availability", () => {
    expect(blocked("Milka mlečna čokolada 100 g je na policah.").blocked).toBe(true);
    expect(blocked("Milka mlečna čokolada 100 g dobiš v vseh trgovinah SPAR.").blocked).toBe(true);
    expect(blocked("Za zalogo v svoji trgovini vprašaj prodajalca.").blocked).toBe(false);
    expect(blocked("Ali je na voljo v tvoji trgovini, ne vem.").blocked).toBe(false);
  });

  it("in-store layout: no floor plan backs an aisle, shelf or position (department guidance is fine)", () => {
    expect(blocked("Gauda sir 1 kg najdeš v prehodu 7.").blocked).toBe(true);
    expect(blocked("Milka mlečna čokolada 100 g je na tretji polici desno od vhoda.").blocked).toBe(true);
    expect(blocked("Gauda sir 1 kg je običajno v oddelku s siri; natančnega prehoda ne poznam.").blocked).toBe(false);
    expect(productClaims(words("je levo ob vhodu"), []).map((c) => c.cls)).toEqual(["store_layout"]);
  });

  it("detector: a claim word the name carries is backed", () => {
    expect(productClaims(words("so slovenska"), words("Slovenska jajca 10 kos"))).toEqual([]);
    expect(productClaims(words("so slovenska"), []).map((c) => c.cls)).toEqual(["origin"]);
  });
});

describe("offer phase, tense and relative dates", () => {
  it("ended / starting later must match the window", () => {
    expect(blocked("Akcija za Milka mlečna čokolada 100 g se je že končala.").blocked).toBe(true);
    expect(blocked("Akcija za Barcaffe kava 400 g se je končala.").blocked).toBe(false);
    expect(blocked("Akcija za Milka mlečna čokolada 100 g se začne v četrtek.").blocked).toBe(true);
    expect(blocked("Akcija za Ego jogurt 500 g se začne v četrtek.").blocked).toBe(false);
    expect(blocked("Pred akcijo je bila Milka mlečna čokolada 100 g dražja.").blocked).toBe(false);
  });

  it("relative dates must be the window's dates", () => {
    expect(blocked("Milka mlečna čokolada 100 g je v akciji do srede.").blocked).toBe(false);
    expect(blocked("Milka mlečna čokolada 100 g je v akciji do nedelje.").blocked).toBe(true);
    expect(blocked("Akcija za Milka mlečna čokolada 100 g velja še en dan.").blocked).toBe(false);
    expect(blocked("Akcija za Milka mlečna čokolada 100 g velja še pet dni.").blocked).toBe(true);
  });

  it("tense and relative-date readers", () => {
    expect(tenseClaim(words("akcija se je koncala"), false)).toEqual({ ended: true, upcoming: null });
    expect(tenseClaim(words("akcija se ni koncala"), true)).toEqual({ ended: false, upcoming: null });
    expect(tenseClaim(words("bo v akciji prihodnji teden"), false).upcoming).toBe("next_week");
    expect(relativeDates(words("do nedelje"), AS_OF, () => null)).toEqual([{ iso: ["2026-12-13"], role: "to", raw: "nedelje" }]);
  });

  it("a product with no offer in the turn is not described as currently in promotion", () => {
    const ledger = new FactLedger(AS_OF, ["Kaj imam na seznamu?"]);
    ledger.addName("kruh", "Polnozrnati kruh 500 g");
    const opts = { ledger, appliedOps: new Set<never>() };
    expect(validateAnswer("Polnozrnati kruh 500 g je trenutno v akciji.", opts).violations.length).toBeGreaterThan(0);
    expect(validateAnswer("Za Polnozrnati kruh 500 g v podatkih ni akcijske cene.", opts).violations.length).toBe(0);
  });
});

describe("discount attribution", () => {
  it("a percentage is bound to the products of its clause", () => {
    expect(blocked("Milka mlečna čokolada 100 g je znižana za 34 %.").blocked).toBe(false);
    expect(blocked("Slovenska jajca 10 kos so znižana za 34 %.").blocked).toBe(true);
    expect(blocked("Gauda sir 1 kg je cenejši za 33 %.").blocked).toBe(false);
  });
});
