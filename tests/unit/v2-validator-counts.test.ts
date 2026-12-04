import { describe, expect, it } from "vitest";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateSentence } from "@/lib/assistant/v2/validator";

// Validator false positives on counts: a number of packs ("3 kosov") is not a pack size, and how many catalogs there
// are is a fact of the publication list or of the offers shown. Wrong counts are still caught.

const MILK = { pid: "sveze-mleko-spar-3-5-pet-1l-4426", oid: "offer-sveze-mleko-spar-3-5-pet-1l-4426" };
const ALPSKO = { pid: "alpsko-mleko-1l-4326", oid: "offer-alpsko-mleko-1l-4326" };

function ledger(budgetCents?: number): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: [
      { kind: "price", productId: MILK.pid, offerId: MILK.oid, cents: 119, label: "price" },
      { kind: "price", productId: ALPSKO.pid, offerId: ALPSKO.oid, cents: 99, label: "price" },
    ],
    productIds: [MILK.pid, ALPSKO.pid],
    offerIds: [MILK.oid, ALPSKO.oid],
  });
  if (budgetCents) l.addFacts([{ kind: "total", ref: "user.budget", cents: budgetCents, label: "budget" }]);
  return l;
}

const reasons = (s: string, l: TurnLedger) => validateSentence(s, l).map((v) => `${v.raw} (${v.reason})`);

describe("pack counts", () => {
  it("one piece is never a claim", () => {
    expect(reasons("Sveže mleko je 1 kos po 1,19 €.", ledger())).toEqual([]);
  });

  it("as many packs as the budget buys is derived, not invented", () => {
    // 5,00 € / 1,19 € = 4 packs
    expect(reasons("Tvoj proračun je 5 €. Svežega mleka dobiš 4 kose.", ledger(500))).toEqual([]);
    expect(reasons("Tvoj proračun je 5 €. Svežega mleka dobiš 9 kosov.", ledger(500))).not.toEqual([]);
  });

  it("the multiplier of a quoted line total is derived", () => {
    const l = ledger();
    l.addFacts([{ kind: "total", ref: "line", cents: 357, label: "line" }]); // 3 × 1,19 €
    expect(reasons("3 kosov svežega mleka stane skupaj 3,57 €.", l)).toEqual([]);
  });

  it("a pack count with nothing behind it is still caught", () => {
    expect(reasons("V paketu je 7 kosov.", ledger())).not.toEqual([]);
  });

  it("a piece count printed in the offer's condition note is a fact (»ob nakupu 3 kosov = 1 kos«)", () => {
    const RADLER = { pid: "union-radler-isotonic-limona-0-5l-4426", oid: "offer-union-radler-isotonic-limona-0-5l-4426" };
    const l = new TurnLedger("2026-10-30");
    l.addResult({
      facts: [{ kind: "price", productId: RADLER.pid, offerId: RADLER.oid, cents: 87, label: "price" }],
      productIds: [RADLER.pid],
      offerIds: [RADLER.oid],
    });
    expect(reasons("Ob nakupu 3 kosov Union Radlerja dobiš 1 kos brezplačno.", l)).toEqual([]);
    // Only the printed count, and only as pieces: other piece counts and counts of products are still checked.
    expect(reasons("V paketu je 7 kosov.", l)).not.toEqual([]);
    expect(reasons("Našel sem 3 izdelke.", l)).not.toEqual([]);
  });
});

describe("derived unit prices", () => {
  const FA = { pid: "fa-gel-za-prhanje-mega0826", oid: "offer-fa-gel-za-prhanje-mega0826" }; // 400 ml, 2,29 €
  const fa = () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [{ kind: "price", productId: FA.pid, offerId: FA.oid, cents: 229, label: "price" }], productIds: [FA.pid], offerIds: [FA.oid] });
    return l;
  };

  it("a unit price with its reference unit written before the amount is derived (2,29 € / 0,4 l = 5,73 €)", () => {
    expect(reasons("Gel za prhanje Fa (400 ml) stane 2,29 €, cena na liter pa 5,73 €.", fa())).toEqual([]);
    expect(reasons("Gel za prhanje Fa stane 2,29 €, kar je 5,73 € na liter.", fa())).toEqual([]);
  });

  it("a wrong unit price is still caught", () => {
    expect(reasons("Gel za prhanje Fa (400 ml) stane 2,29 €, cena na liter pa 6,73 €.", fa())).not.toEqual([]);
    expect(reasons("Gel za prhanje Fa (400 ml) stane 2,29 €, cena na 100 ml pa 5,73 €.", fa())).not.toEqual([]);
    // Without a reference unit the amount is no unit price at all.
    expect(reasons("Gel za prhanje Fa (400 ml) stane 2,29 €, drugi pa 5,73 €.", fa())).not.toEqual([]);
  });
});

describe("catalog counts", () => {
  it("the number of catalogs among the offers shown is a fact", () => {
    expect(reasons("Mleko je v 2 katalogih.", ledger())).toEqual([]);
    expect(reasons("Mleko je v 5 katalogih.", ledger())).not.toEqual([]);
  });

  it("the number of listed publications is a fact once the engine seeds it", async () => {
    const pubs = (await getCatalogRepository().listPublications()).filter((p) => !p.historical && p.validFrom && p.validTo);
    expect(pubs.length).toBeGreaterThan(2);
    const l = ledger();
    l.addFacts([{ kind: "count", ref: "pub.count", value: pubs.length }]);
    expect(reasons(`Imam ${pubs.length} kataloga.`, l)).toEqual([]);
  });
});
