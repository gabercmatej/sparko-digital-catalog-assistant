import { describe, expect, it } from "vitest";
import { emptyState, recordShown } from "@/lib/assistant/v2/state";
import { toBaseQuantity, TurnLedger } from "@/lib/assistant/v2/ledger";

const PID = "sopek-nageljnov-4426";
const OID = "offer-sopek-nageljnov-4426";
const WINE = "vino-refosk-vinakoper-4426";
const WINE_OFFER = "offer-vino-refosk-vinakoper-4426";

describe("TurnLedger", () => {
  it("starts empty except for trivial counts", () => {
    const l = new TurnLedger("2026-10-30");
    expect(l.hasMoney(399)).toBe(false);
    expect(l.knowsProduct(PID)).toBe(false);
    expect(l.hasCount(1)).toBe(true);
    expect(l.hasCount(4)).toBe(false);
  });

  it("collects facts, ids and id-list counts from a tool result", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({
      facts: [{ kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" }],
      productIds: [PID, WINE],
      offerIds: [OID, WINE_OFFER],
    });
    expect(l.hasMoney(399)).toBe(true);
    expect(l.knowsProduct(PID)).toBe(true);
    expect(l.knowsOffer(WINE_OFFER)).toBe(true);
    expect(l.hasCount(2)).toBe(true);
    expect(l.productIds()).toEqual(expect.arrayContaining([PID, WINE]));
  });

  it("resolves both product and offer ids to the pair", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [], productIds: [PID], offerIds: [OID] });
    expect(l.resolve(OID)).toEqual({ productId: PID, offerId: OID });
    expect(l.resolve(PID)).toEqual({ productId: PID, offerId: OID });
    expect(l.resolve("izmisljen-izdelek")).toBeNull();
  });

  it("ignores product ids the catalog does not know", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [], productIds: ["ni-v-katalogu-123"], offerIds: [] });
    expect(l.knowsProduct("ni-v-katalogu-123")).toBe(false);
  });

  it("adds the pack quantity of linked offers", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [], productIds: [WINE], offerIds: [WINE_OFFER] });
    expect(l.hasQuantity(1, "l")).toBe(true);
    expect(l.hasQuantity(1000, "ml")).toBe(true);
    expect(l.hasQuantity(750, "ml")).toBe(false);
  });

  it("is lenient for percent rounding and trivial quantities", () => {
    const l = new TurnLedger("2026-10-30");
    l.addFacts([{ kind: "percent", productId: PID, offerId: OID, value: 24.6 }]);
    expect(l.hasPercent(25)).toBe(true);
    expect(l.hasPercent(30)).toBe(false);
    expect(l.hasQuantity(100, "g")).toBe(true); // "na 100 g" unit prices
    expect(l.hasQuantity(3, "zavojčki")).toBe(true); // unknown unit is not checked
  });

  it("accepts a day-month date when the full date is known", () => {
    const l = new TurnLedger("2026-10-30");
    l.addFacts([{ kind: "date", ref: OID, iso: "2026-11-03", label: "valid_to" }]);
    expect(l.hasDate("2026-11-03")).toBe(true);
    expect(l.hasDate("--11-03")).toBe(true);
    expect(l.hasDate("--11-04")).toBe(false);
  });

  it("accepts page labels from page facts", () => {
    const l = new TurnLedger("2026-10-30");
    l.addFacts([{ kind: "page", productId: PID, catalogId: "spar-4426", pdfPageNumber: 14, printedPageLabel: "12" }]);
    expect(l.hasPage("12")).toBe(true);
    expect(l.hasPage("99")).toBe(false);
  });

  it("user numbers back only a budget, a quantity and a count (round 5: never a page, price or percent)", () => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText("Imam 20 € in 4 osebe, stran 7.");
    expect(l.hasMoney(2000)).toBe(true);
    expect(l.isTotal(2000)).toBe(true);
    expect(l.hasCount(4)).toBe(true);
    expect(l.hasPage("7")).toBe(false);
  });

  it("turns session state into count/budget facts (shown ids are seeded by the engine)", () => {
    const l = new TurnLedger("2026-10-30");
    const s = recordShown(emptyState(), [{ productId: PID, offerId: OID }, { productId: WINE, offerId: WINE_OFFER }, { productId: "x", offerId: "y" }], 1);
    s.constraints.budgetCents = 1500;
    s.constraints.servings = 6;
    l.addState(s);
    expect(l.hasMoney(1500)).toBe(true);
    expect(l.hasCount(6)).toBe(true);
    expect(l.hasCount(3)).toBe(true);
    expect(l.resolve(PID)).toBeNull();
  });

  it("digest is a non-empty summary once facts exist", () => {
    const l = new TurnLedger("2026-10-30");
    l.addFacts([{ kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" }]);
    expect(typeof l.digest()).toBe("string");
  });
});

describe("toBaseQuantity", () => {
  it("normalises to g / ml / kos", () => {
    expect(toBaseQuantity(1, "kg")).toEqual({ amount: 1000, unit: "g" });
    expect(toBaseQuantity(1.5, "l")).toEqual({ amount: 1500, unit: "ml" });
    expect(toBaseQuantity(6, "kos")).toEqual({ amount: 6, unit: "kos" });
    expect(toBaseQuantity(2, "lonček")).toBeNull();
  });
});

describe("TurnLedger catalog codes and allowed values", () => {
  it("knows the catalog code of every linked offer and of added publication labels", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({ facts: [{ kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" }], productIds: [PID], offerIds: [OID] });
    l.addCatalogCode("43/26");
    expect(l.hasCatalogCode("4426")).toBe(true);
    expect(l.hasCatalogCode("44/26")).toBe(true);
    expect(l.hasCatalogCode("4326")).toBe(true);
    expect(l.hasCatalogCode("4526")).toBe(false);
  });

  it("lists the exact allowed values for a repair prompt", () => {
    const l = new TurnLedger("2026-10-30");
    l.addResult({
      facts: [
        { kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" },
        { kind: "price", productId: PID, offerId: OID, cents: 499, label: "regular" },
        { kind: "total", ref: "basket", cents: 1250, label: "total" },
      ],
      productIds: [PID],
      offerIds: [OID],
    });
    const lines = l.allowedValues().join("\n");
    expect(lines).toContain("3,99 €");
    expect(lines).toContain("4,99 €");
    expect(lines).toContain("12,50 €");
    expect(lines).toContain("44/26");
  });
});

describe("TurnLedger printed product text", () => {
  it("treats percents and quantities printed in a surfaced product's name/descriptor/pack as facts", () => {
    const milk = "sveze-mleko-spar-3-5-pet-1l-4426";
    const water = "jamnica-mineralna-gazirana-4x1-5l-4426";
    const l = new TurnLedger("2026-10-30");
    expect(l.hasPercent(3.5)).toBe(false);
    l.addResult({ facts: [{ kind: "price", productId: milk, offerId: `offer-${milk}`, cents: 99, label: "price" }], productIds: [milk], offerIds: [`offer-${milk}`] });
    l.addResult({ facts: [], productIds: [water], offerIds: [] });
    expect(l.hasPercent(3.5)).toBe(true);
    expect(l.hasQuantity(1.5, "l")).toBe(true); // "4 × 1,5 l"
    expect(l.hasQuantity(6, "l")).toBe(true); // total pack quantity
    expect(l.hasPercent(4.6)).toBe(false);
    expect(l.hasQuantity(2.772, "l")).toBe(false);
  });
});
