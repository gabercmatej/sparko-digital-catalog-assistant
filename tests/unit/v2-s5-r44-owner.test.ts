import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateText } from "@/lib/assistant/v2/validator";

// R4-4 false positives of »cena ne pripada izdelku« from the live probe (real catalog products, catalog 4426 prices).
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (reg. 1,55)
const UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (reg. 1,65)
const NESCAFE = "nescafe-classic-instant-kava-200g-4426"; // 6,99 € (reg. 10,49)
const BARCAFFE = "barcaffe-classic-mleta-kava-xxl-4426"; // 7,19 €
const STARBUCKS = "kava-starbucks-220ml-4426"; // 1,59 € (reg. 2,29)

function ledger(prices: [string, number, number?][]): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: prices.flatMap(([id, price, regular]) => [
      { kind: "price" as const, productId: id, offerId: `offer-${id}`, cents: price, label: "price" as const },
      ...(regular ? [{ kind: "price" as const, productId: id, offerId: `offer-${id}`, cents: regular, label: "regular" as const }] : []),
    ]),
    productIds: prices.map(([id]) => id),
    offerIds: prices.map(([id]) => `offer-${id}`),
  });
  return l;
}

const MILKS = (): TurnLedger => ledger([[MILK, 119, 155], [UHT, 99, 165]]);
const COFFEES = (): TurnLedger => ledger([[STARBUCKS, 159, 229], [NESCAFE, 699, 1049], [BARCAFFE, 719]]);

const money = (text: string, l: TurnLedger) => validateText(text, l).filter((v) => v.kind === "money");

describe("R4-4: a subjectless price carries the best-matched product of the previous sentence", () => {
  it("»Instant kava Nescafé Classic … Cena je 6,99 €« is Nescafé's price, not Barcaffé Classic mleta kava's", () => {
    expect(money("Instant kava Nescafé Classic, 200 g, je shranjena v Moj katalog. Cena je 6,99 € s kartico SPAR plus.", COFFEES())).toEqual([]);
  });
  it("a swapped carried price is still blocked", () => {
    expect(money("Instant kava Nescafé Classic, 200 g, je shranjena v Moj katalog. Cena je 7,19 € s kartico SPAR plus.", COFFEES())).not.toEqual([]);
    expect(money("Barcaffé Classic mleta kava XXL je shranjena. Cena je 6,99 €.", COFFEES())).not.toEqual([]);
  });
});

describe("R4-4: the owner named right after the amount", () => {
  it("an apposition »0,99 € (Pomursko mleko, …)« names whose price it is", () => {
    expect(money("Najcenejše svetlo mleko 3,5 % v 1-litrski embalaži stane 0,99 € (Pomursko mleko, prej 1,65 €).", MILKS())).toEqual([]);
  });
  it("»0,99 € pri Pomurskih mlekarnah (trajno) ali 1,19 € pri SPAR (sveže)«: the »pri« name is not the next amount's subject", () => {
    expect(money("Mleko 3,5 % v 1-litrski embalaži stane **0,99 €** pri Pomurskih mlekarnah (trajno) ali **1,19 €** pri SPAR (sveže).", MILKS())).toEqual([]);
  });
  it("the apposition / »pri« name with the other product's price is a swap", () => {
    expect(money("Mleko stane 1,19 € (Pomursko mleko, prej 1,65 €).", MILKS())).not.toEqual([]);
    expect(money("Mleko stane 1,19 € pri Pomurskih mlekarnah.", MILKS())).not.toEqual([]);
    expect(money("Trajno Pomursko mleko stane 1,19 € (Sveže mleko SPAR).", MILKS())).toEqual([]); // the apposition names Sveže: its price
    expect(money("Sveže mleko SPAR stane 0,99 € (Sveže mleko SPAR, prej 1,55 €).", MILKS())).not.toEqual([]);
  });
  it("a parenthesis that is not an apposition does not rebind the amount", () => {
    expect(money("Sveže mleko SPAR je dražje, stane 0,99 € (Pomursko je cenejše).", MILKS())).not.toEqual([]);
    expect(money("Sveže mleko SPAR stane 0,99 €.", MILKS())).not.toEqual([]);
    expect(money("Sveže mleko SPAR stane 1,19 € (Pomursko mleko je cenejše).", MILKS())).toEqual([]);
  });
});
