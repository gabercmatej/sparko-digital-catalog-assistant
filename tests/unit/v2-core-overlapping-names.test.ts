/**
 * R6-01: a price binds to the most specific product a sentence names. Products whose names share a word (two milks,
 * two coffees, one brand with two products) or a short stem ("sir" / "sirup") never lend each other a price, and a
 * calculated total is never the price of one product.
 */
import { describe, expect, it } from "vitest";
import type { LedgerFact } from "@/lib/assistant/v2/contracts";
import { FactLedger } from "@/lib/assistant/v2/core/facts";
import { validateAnswer } from "@/lib/assistant/v2/core/validator";

const AS_OF = "2026-12-07";

type P = { id: string; name: string; cents: number };

function ledgerOf(products: P[], totals: { cents: number; label: "total" }[] = []): FactLedger {
  const l = new FactLedger(AS_OF, ["Kaj je v akciji?"]);
  l.add(products.map((p) => ({ kind: "price" as const, productId: p.id, offerId: `o-${p.id}`, cents: p.cents, label: "price" as const })));
  l.add(totals.map((t): LedgerFact => ({ kind: "total", ref: t.label, cents: t.cents, label: t.label })));
  for (const p of products) l.addName(p.id, p.name);
  return l;
}

const MILKS: P[] = [
  { id: "p1", name: "Alpsko mleko 3,5 % 1 l", cents: 119 },
  { id: "p2", name: "Mleko Zelene doline 1 l", cents: 99 },
];
const COFFEES: P[] = [
  { id: "bc", name: "Barcaffe Classic mleta kava 500 g", cents: 599 },
  { id: "il", name: "Illy Classico mleta kava 250 g", cents: 899 },
];
const MILKA: P[] = [
  { id: "mc", name: "Milka čokolada mlečna 100 g", cents: 89 },
  { id: "mp", name: "Milka piškoti Choco 150 g", cents: 199 },
];
const SIR: P[] = [
  { id: "ch", name: "Sir Edamec 200 g", cents: 249 },
  { id: "sy", name: "Sirup malina 1 l", cents: 349 },
];

const violations = (text: string, l: FactLedger) => validateAnswer(text, { ledger: l, appliedOps: new Set(), touched: [] }).violations;

describe("R6-01: two milks share the noun 'mleko'", () => {
  const l = () => ledgerOf(MILKS, [{ cents: 218, label: "total" }]);
  it.each(["Alpsko mleko stane 0,99 €.", "Mleko Zelene doline stane 1,19 €.", "Alpsko mleko je zdaj po 0,99 €, kar je ugodno."])(
    "blocks the other milk's price: %s",
    (text) => expect(violations(text, l())).not.toEqual([]),
  );
  it.each(["Alpsko mleko stane 1,19 €.", "Mleko Zelene doline stane 0,99 €.", "Alpsko mleko stane 1,19 €, Mleko Zelene doline pa 0,99 €."])(
    "accepts each milk's own price: %s",
    (text) => expect(violations(text, l())).toEqual([]),
  );
  it("blocks a bare 'mleko' at a price only one of the two milks has", () => {
    expect(violations("Mleko stane 0,99 €.", l())).not.toEqual([]);
  });
  it("never accepts a calculated total as one milk's price", () => {
    expect(violations("Alpsko mleko stane 2,18 €.", l())).not.toEqual([]);
  });
  it("accepts the total when the sentence names both milks", () => {
    expect(violations("Alpsko mleko in Mleko Zelene doline skupaj staneta 2,18 €.", l())).toEqual([]);
  });
});

describe("R6-01: two coffees share 'mleta kava' and 'class'", () => {
  const l = () => ledgerOf(COFFEES);
  it("blocks Illy's price for Barcaffe and the reverse", () => {
    expect(violations("Barcaffe mleta kava stane 8,99 €.", l())).not.toEqual([]);
    expect(violations("Illy kava stane 5,99 €.", l())).not.toEqual([]);
  });
  it("accepts each coffee's own price", () => {
    expect(violations("Barcaffe mleta kava stane 5,99 €, Illy pa 8,99 €.", l())).toEqual([]);
  });
  it("one name in two catalogs is one product: either price is true for it", () => {
    const same = ledgerOf([
      { id: "k1", name: "Mleta kava 500 g", cents: 599 },
      { id: "k2", name: "Mleta kava 500 g", cents: 649 },
    ]);
    expect(violations("Mleta kava 500 g stane 5,99 €.", same)).toEqual([]);
    expect(violations("Mleta kava 500 g stane 6,49 €.", same)).toEqual([]);
  });
  it("blocks a bare 'kava' at a price only one coffee has", () => {
    expect(violations("Kava stane 5,99 €.", l())).not.toEqual([]);
  });
});

describe("R6-01: one brand, two products", () => {
  const l = () => ledgerOf(MILKA);
  it("blocks the chocolate's price for the biscuits", () => {
    expect(violations("Milka piškoti stanejo 0,89 €.", l())).not.toEqual([]);
  });
  it("accepts each product's own price", () => {
    expect(violations("Milka čokolada stane 0,89 €, Milka piškoti pa 1,99 €.", l())).toEqual([]);
  });
});

describe("R6-01: a 3-letter name word is a whole word, not a prefix", () => {
  const l = () => ledgerOf(SIR);
  it("'sirup' does not name the cheese, so the cheese's price is not the syrup's", () => {
    expect(violations("Sirup stane 2,49 €.", l())).not.toEqual([]);
  });
  it.each(["Sirup stane 3,49 €.", "Sir stane 2,49 €.", "Sira je 2,49 €, sirupa pa 3,49 €."])("accepts the own price: %s", (text) =>
    expect(violations(text, l())).toEqual([]),
  );
  it("a 4-letter name word keeps its case forms ('kruh' / 'kruha')", () => {
    const k = ledgerOf([{ id: "kr", name: "Kruh polnozrnati 500 g", cents: 179 }]);
    expect(violations("Kruha je 1,79 €.", k)).toEqual([]);
  });
});
