import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { archiveCurrentness, validateText } from "@/lib/assistant/v2/validator";

// Derived money amounts (n × price, sums, differences) and budget amounts: review D-1, D-2, D-3 (delta 7a8c202).
// Real catalog products; prices from catalog 4426.
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (reg. 1,55)
const UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (reg. 1,65)

function ledger(userText = ""): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: [
      { kind: "price", productId: MILK, offerId: `offer-${MILK}`, cents: 119, label: "price" },
      { kind: "price", productId: MILK, offerId: `offer-${MILK}`, cents: 155, label: "regular" },
      { kind: "price", productId: UHT, offerId: `offer-${UHT}`, cents: 99, label: "price" },
      { kind: "price", productId: UHT, offerId: `offer-${UHT}`, cents: 165, label: "regular" },
    ],
    productIds: [MILK, UHT],
    offerIds: [`offer-${MILK}`, `offer-${UHT}`],
  });
  if (userText) l.addUserText(userText);
  return l;
}

const blocked = (text: string, l: TurnLedger) => validateText(text, l).length > 0;

describe("D-1: user-typed counts are multipliers only in a total's clause", () => {
  it("servings do not turn n × price into the product's price", () => {
    expect(blocked("Sveže mleko stane 4,76 €.", ledger("kaj kupim za 4 osebe?"))).toBe(true);
    expect(blocked("Trajno Pomursko mleko stane 3,96 €.", ledger("kaj kupim za 4 osebe?"))).toBe(true);
  });
  it("date parts are never multipliers", () => {
    expect(blocked("Sveže mleko stane 14,28 €.", ledger("kaj je v akciji 12. 11.?"))).toBe(true);
    expect(blocked("Skupaj 14,28 €.", ledger("kaj je v akciji 12. 11.?"))).toBe(true);
  });
  it("a total for the user's servings passes", () => {
    expect(validateText("Skupaj za 4 osebe: 4,76 €.", ledger("kaj kupim za 4 osebe?"))).toEqual([]);
    expect(validateText("Sveže mleko stane 1,19 €, za vse skupaj 4,76 €.", ledger("mleko za 4 osebe"))).toEqual([]);
  });
  it("an explicit multiplier in the sentence passes", () => {
    expect(validateText("2 × 1,19 € = 2,38 €.", ledger())).toEqual([]);
  });
});

describe("D-2: sums and differences are built from offer prices only", () => {
  it("a correct total of the named products passes", () => {
    expect(validateText("Sveže mleko stane 1,19 €. Trajno Pomursko mleko stane 0,99 €. Skupaj 2,18 €.", ledger())).toEqual([]);
    expect(blocked("Sveže mleko stane 1,19 €. Trajno Pomursko mleko stane 0,99 €. Skupaj 2,28 €.", ledger())).toBe(true);
  });
  it("a total built from regular prices is blocked", () => {
    // 1,55 + 1,65 = 3,20: regular prices are not what the basket costs
    const l = ledger();
    expect(validateText("Sveže mleko stane 1,19 € (redno 1,55 €).", l)).toEqual([]);
    expect(validateText("Trajno Pomursko mleko stane 0,99 € (redno 1,65 €).", l)).toEqual([]);
    expect(blocked("Skupaj boš plačal 3,20 €.", l)).toBe(true);
    expect(validateText("Skupaj boš plačal 2,18 €.", l)).toEqual([]);
  });
  it("a difference bound to a product must involve that product's own price", () => {
    const l = ledger();
    expect(validateText("Sveže mleko stane 1,19 €.", l)).toEqual([]);
    expect(validateText("Trajno Pomursko mleko stane 0,99 €.", l)).toEqual([]);
    // 0,20 = 1,19 − 0,99 involves Sveže mleko's price: fine
    expect(validateText("Trajno Pomursko mleko je ceneje za 0,20 €.", l)).toEqual([]);
    // 0,66 = 1,65 − 0,99 is the UHT saving: not something Sveže mleko costs less by
    expect(blocked("Sveže mleko stane manj, 0,66 €.", l)).toBe(true);
  });
});

describe("D-3: a budget amount is not a product's price", () => {
  it("budget stated as what something costs is blocked", () => {
    expect(blocked("Kava stane 20 €.", ledger("imam 20 €"))).toBe(true);
    expect(blocked("Najcenejša kava stane 20,00 €.", ledger("imam 20 €"))).toBe(true);
  });
  it("a total word elsewhere in the sentence does not exempt a bound budget-as-price", () => {
    expect(blocked("Sveže mleko stane 20 €, skupaj s kruhom pa več.", ledger("imam 20 €"))).toBe(true);
  });
  it("the budget as a budget passes", () => {
    expect(validateText("Za 20 € dobiš več izdelkov.", ledger("imam 20 €"))).toEqual([]);
    expect(validateText("Tvoj proračun je 20 €.", ledger("imam 20 €"))).toEqual([]);
    expect(validateText("Izbral sem izdelke do 20 €.", ledger("imam 20 €"))).toEqual([]);
  });
});

describe("D-4 / D-5: more present-tense currentness in archive mode", () => {
  it("flags 'še traja', 'velja (še) do nedelje / konca tedna' and 'zdaj poceni'", () => {
    expect(archiveCurrentness("Akcija za Sveže mleko še traja, 1,19 €.")).not.toBeNull();
    expect(archiveCurrentness("Sveže mleko ima popust 23 % in velja do nedelje.")).not.toBeNull();
    expect(archiveCurrentness("Sveže mleko velja še do konca tedna za 1,19 €.")).not.toBeNull();
    expect(archiveCurrentness("Hvala, mleko je zdaj poceni.")).not.toBeNull();
  });
  it("past tense and archive statements still pass", () => {
    expect(archiveCurrentness("Ponudba je veljala do nedelje, 9. 11.")).toBeNull();
    expect(archiveCurrentness("Akcija je trajala do konca tedna, cena je bila 1,19 €.")).toBeNull();
    expect(archiveCurrentness("Trenutno ni aktivnih ponudb.")).toBeNull();
  });
});

describe("D-6: comparative adjectives count as a difference", () => {
  it("'cenejše za' the product's saving passes", () => {
    expect(validateText("Sveže mleko je cenejše za 0,36 €.", ledger())).toEqual([]);
  });
});
