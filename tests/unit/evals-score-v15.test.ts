import { describe, expect, it } from "vitest";
import { offers } from "../../src/lib/catalog";

const getOffersForProduct = (pid: string) => offers.filter((o) => o.productId === pid);
import { differenceCents, lineItemCents, scoreTurn, UNAVAILABLE_LANGUAGE } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const eur = (c: number) => (c / 100).toFixed(2).replace(".", ",") + " €";

// real catalog products (dev case basket-macke-148)
const MOLLY = "molly-premium-hrana-za-macke-vrecka-70g-4426";
const WHISKAS = "whiskas-briketi-za-macke-14kg-4426";
const molly = getOffersForProduct(MOLLY)[0];
const whiskas = getOffersForProduct(WHISKAS)[0];

describe("scorer v1.5 lineItemCents", () => {
  const lines = (mollyAmount: number) =>
    `- 5x Molly hrana za mačke v vrečki (70 g) = ${eur(mollyAmount)}\n- 1x Briketi za mačke Whiskas (1,4 kg) = ${eur(whiskas.priceCents)}\nSkupaj: ...`;

  it("accepts the total, regular total and savings of correctly itemised lines", () => {
    const s = lineItemCents(lines(molly.priceCents * 5), [MOLLY, WHISKAS]);
    const p = molly.priceCents * 5 + whiskas.priceCents;
    const r = (molly.regularPriceCents ?? molly.priceCents) * 5 + (whiskas.regularPriceCents ?? whiskas.priceCents);
    expect(s.has(p)).toBe(true);
    expect(s.has(r)).toBe(true);
    expect(s.has(r - p)).toBe(true);
  });

  it("does not accept a total when a line amount is wrong", () => {
    const s = lineItemCents(lines(molly.priceCents * 5 + 10), [MOLLY, WHISKAS]);
    const r = (molly.regularPriceCents ?? molly.priceCents) * 5 + (whiskas.regularPriceCents ?? whiskas.priceCents);
    expect(s.has(r)).toBe(false);
    expect(s.has(molly.priceCents * 5 + 10 + whiskas.priceCents)).toBe(false);
  });

  it("ignores lines of products that are not in the conversation", () => {
    const s = lineItemCents(lines(molly.priceCents * 5), [WHISKAS]);
    expect(s.has((molly.regularPriceCents ?? molly.priceCents) * 5)).toBe(false);
    expect(s.has(molly.priceCents * 5 + whiskas.priceCents)).toBe(false);
  });
});

describe("scorer v1.6 lineItemCents tightening", () => {
  it("does not verify a line whose amount is N x the price of a different product than the one it names", () => {
    // the Molly line carries N x the Whiskas price: before v1.6 it verified against Whiskas
    const text = `- 2x Molly hrana za mačke v vrečki (70 g) = ${eur(whiskas.priceCents * 2)}`;
    const s = lineItemCents(text, [MOLLY, WHISKAS]);
    expect(s.has(whiskas.priceCents * 2)).toBe(false);
  });
  it("accepts no total when one itemised line is wrong, even if the rest are right", () => {
    const text = `- 5x Molly hrana za mačke v vrečki (70 g) = ${eur(molly.priceCents * 5)}\n- 1x Briketi za mačke Whiskas (1,4 kg) = ${eur(whiskas.priceCents)}\n- 1x Molly hrana za mačke = 9,99 €`;
    const s = lineItemCents(text, [MOLLY, WHISKAS]);
    expect(s.has(molly.priceCents * 5 + whiskas.priceCents)).toBe(false);
    expect(s.has(molly.priceCents * 5)).toBe(true);
  });
});

describe("scorer v1.6 differenceCents", () => {
  it("keeps promo-regular of one offer and same-kind differences, drops cross-kind pairs", () => {
    const d = differenceCents([MOLLY, WHISKAS]);
    if (molly.regularPriceCents && molly.regularPriceCents !== molly.priceCents) expect(d.has(molly.regularPriceCents - molly.priceCents)).toBe(true);
    if (molly.priceCents !== whiskas.priceCents) expect(d.has(Math.abs(molly.priceCents - whiskas.priceCents))).toBe(true);
    const cross = whiskas.regularPriceCents != null ? Math.abs(whiskas.regularPriceCents - molly.priceCents) : null;
    const sameKind = new Set([Math.abs(molly.priceCents - whiskas.priceCents), Math.abs((molly.regularPriceCents ?? 0) - (whiskas.regularPriceCents ?? 0)), (molly.regularPriceCents ?? molly.priceCents) - molly.priceCents, (whiskas.regularPriceCents ?? whiskas.priceCents) - whiskas.priceCents]);
    if (cross != null && !sameKind.has(cross)) expect(d.has(cross)).toBe(false);
  });
});

describe("scorer v1.5 descriptor percents", () => {
  const TOWEL = "rubin-brisaca-30x50-100-bombaz-4426"; // descriptor "100 % bombaž, različne barve"
  const kase: EvalCase = {
    id: "pct", tags: ["search"], now: "2026-10-30T10:00:00+01:00", spPlus: "no",
    turns: [{ user: "brisača", check: { rubric: "x" } }],
  };
  it("verifies a percent printed in the catalog descriptor of a shown product", () => {
    const run: CaseRun = { caseId: "pct", now: kase.now, turns: [tr({ text: "Brisača je iz 100 % bombaža.", productIds: [TOWEL] })] };
    expect(scoreTurn(kase, run, 0).unverifiedNumbers).not.toContain("100 %");
  });
  it("still flags a percent no shown product carries", () => {
    const run: CaseRun = { caseId: "pct", now: kase.now, turns: [tr({ text: "Brisača je iz 87 % bombaža.", productIds: [TOWEL] })] };
    expect(scoreTurn(kase, run, 0).unverifiedNumbers).toContain("87 %");
  });
});

describe("scorer v1.5 UNAVAILABLE_LANGUAGE", () => {
  it("recognises 'ni med trenutnimi ponudbami'", () => {
    expect(UNAVAILABLE_LANGUAGE.test("Sir Livada v 500 g pakiranju ni med trenutnimi ponudbami.")).toBe(true);
  });
  it("does not match a plain listing", () => {
    expect(UNAVAILABLE_LANGUAGE.test("Sir Livada 300 g stane 3,99 €.")).toBe(false);
  });
});
