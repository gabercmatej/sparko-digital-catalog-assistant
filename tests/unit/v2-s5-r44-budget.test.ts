import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateText } from "@/lib/assistant/v2/validator";
import { emptyState, interpretFollowUp, packCount } from "@/lib/assistant/v2/state";

// R4-4: amounts the user states (budget) are verified, total − budget is derived, and the budget said as a limit next
// to a product is not that product's price. Real catalog products; prices from catalog 4426.
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (reg. 1,55)
const UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (reg. 1,65)

function ledger(userText = "", extraTotals: number[] = []): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: [
      { kind: "price", productId: MILK, offerId: `offer-${MILK}`, cents: 119, label: "price" },
      { kind: "price", productId: MILK, offerId: `offer-${MILK}`, cents: 155, label: "regular" },
      { kind: "price", productId: UHT, offerId: `offer-${UHT}`, cents: 99, label: "price" },
      { kind: "price", productId: UHT, offerId: `offer-${UHT}`, cents: 165, label: "regular" },
      ...extraTotals.map((cents) => ({ kind: "total" as const, ref: "recipe.total", cents, label: "total" as const })),
    ],
    productIds: [MILK, UHT],
    offerIds: [`offer-${MILK}`, `offer-${UHT}`],
  });
  if (userText) l.addUserText(userText);
  return l;
}

const blocked = (text: string, l: TurnLedger) => validateText(text, l).length > 0;

describe("R4-4: the budget the user states, in any wording", () => {
  it("state reads 'z 5 evri', 'imam samo 5 evrov' and 'za 5 jurjev' as a 5 € budget", () => {
    for (const q of ["Kaj lahko kupim za zajtrk z 5 evri?", "Jutri imam goste na zajtrku, pa imam samo 5 evrov. Kaj naj kupim?", "zajtrk za 5 jurjev", "Sestavi mi zajtrk do 5 €."]) {
      expect(interpretFollowUp(q, emptyState()).constraints.budgetCents, q).toBe(500);
    }
  });
  it("'za 1,19 €' names a price, not a budget", () => {
    expect(interpretFollowUp("je mleko za 1,19 € v akciji?", emptyState()).constraints.budgetCents).toBeUndefined();
  });
  it("'5 jurjev' is money, not a pack count", () => {
    expect(packCount("zajtrk za 5 jurjev")).toBeNull();
  });
  it("the ledger verifies the same budgets and does not count 5 as persons", () => {
    for (const q of ["z 5 evri", "imam samo 5 evrov", "zajtrk za 5 jurjev"]) {
      const l = ledger(q);
      expect(l.isTotal(500), q).toBe(true);
      expect(l.statedCounts(), q).not.toContain(5);
    }
    expect(ledger("je mleko za 1,19 € v akciji?").isTotal(119)).toBe(false);
  });
});

describe("R4-4: over / under the stated budget", () => {
  it("total − budget is a derived amount", () => {
    const l = ledger("Sestavi mi zajtrk do 5 €.", [657]);
    expect(validateText("Recept stane 6,57 €, to je 1,57 € nad vašimi 5 €.", l)).toEqual([]);
    // not a difference of anything verified
    expect(blocked("Recept stane 6,57 €, to je 1,37 € nad vašimi 5 €.", l)).toBe(true);
  });
  it("without the gap wording the difference is still not verified", () => {
    expect(blocked("Za to dobiš 1,57 € popusta.", ledger("do 5 €", [657]))).toBe(true);
  });
});

describe("R4-4: the budget said as a limit next to a product", () => {
  it("'pod / do <budget>' passes when the named product's offer price is within it", () => {
    expect(validateText("Sveže mleko je pod 2 €.", ledger("mleko pod 2 €"))).toEqual([]);
    expect(validateText("Trajno Pomursko mleko dobiš do 1 €.", ledger("mleko do 1 €"))).toEqual([]);
  });
  it("'do <budget>' is blocked when the product costs more", () => {
    expect(blocked("Sveže mleko dobiš do 1 €.", ledger("mleko do 1 €"))).toBe(true);
    expect(blocked("Sveže mleko stane do 1 €.", ledger("mleko do 1 €"))).toBe(true);
  });
  it("'nad vašimi <budget>' passes with a verified larger amount in the sentence", () => {
    expect(validateText("Sveže mleko stane 1,19 €, kar je nad vašim 1 €.", ledger("mleko do 1 €"))).toEqual([]);
    // no larger verified amount: the budget stays unbound
    expect(blocked("Sveže mleko je nad 1 €.", ledger("mleko do 1 €"))).toBe(true);
  });
  it("the budget stated as what a product costs is still blocked", () => {
    expect(blocked("Kava stane 20 €.", ledger("imam 20 €"))).toBe(true);
    expect(blocked("Sveže mleko stane 20 €.", ledger("imam 20 €"))).toBe(true);
    expect(blocked("Sveže mleko stane 5 €.", ledger("z 5 evri"))).toBe(true);
  });
});
