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

const SCOTTY_WET = "scotty-mokra-hrana-za-pse-12x100g-4426"; // 3,09 € (reg. 3,89); name has no »Scotty«
const SCOTTY_DRY = "scotty-briketi-za-pse-3kg-4426"; // 3,19 € (reg. 3,99); »Briketi za pse Scotty«
const SCOTTY_STICKS = "scotty-priboljsek-za-pse-dental-sticks-720g-4426"; // 3,19 € (reg. 3,99)
const WHISKAS_WET = "whiskas-macja-mokra-hrana-4x85g-4426"; // 4,96 €
const SEGAFREDO = "segafredo-kava-v-zrnu-1kg-4426"; // 19,99 € (reg. 26,99); aliases »selezione crema«, »selezione espresso«
const SEGAFREDO_CREMA = "segafredo-kava-v-zrnu-selezione-crema-despar1626"; // 21,59 € (reg. 26,99), Despar Koper

const MILKS = (): TurnLedger => ledger([[MILK, 119, 155], [UHT, 99, 165]]);
const COFFEES = (): TurnLedger => ledger([[STARBUCKS, 159, 229], [NESCAFE, 699, 1049], [BARCAFFE, 719]]);

const DOGS = (): TurnLedger => ledger([[SCOTTY_WET, 309, 389], [SCOTTY_DRY, 319, 399], [SCOTTY_STICKS, 319, 399], [WHISKAS_WET, 496]]);
const BEANS = (): TurnLedger => ledger([[SEGAFREDO, 1999, 2699], [SEGAFREDO_CREMA, 2159, 2699]]);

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

describe("R4-4: a brand shared by several products", () => {
  it("»Mokra hrana Scotty«: the brand after the product's own name is part of it, not »Briketi za pse Scotty«", () => {
    expect(money("- Mokra hrana Scotty 12 × 100 g: 3,09 € s kartico SPAR plus (redna cena 3,89 €)", DOGS())).toEqual([]);
  });
  it("the other Scotty product's price on »Mokra hrana Scotty« is still a swap", () => {
    expect(money("- Mokra hrana Scotty 12 × 100 g: 3,19 €", DOGS())).not.toEqual([]);
    expect(money("Briketi za pse Scotty stanejo 3,09 €.", DOGS())).not.toEqual([]);
    expect(money("Mokra hrana Whiskas stane 3,09 €.", DOGS())).not.toEqual([]);
  });
  it("the brand alone names every product of the brand, and no other", () => {
    expect(money("Scotty stane 3,09 €.", DOGS())).toEqual([]);
    expect(money("Scotty stane 4,96 €.", DOGS())).not.toEqual([]);
  });
});

const HEINEKEN = "heineken-svetlo-pivo-05l-4426"; // »Pivo Heineken« 1,09 € (reg. 1,49), 0,5 l
const HEINEKEN_00 = "heineken-brezalkoholno-pivo-0-33l-4326"; // »Brezalkoholno pivo Heineken 0,0« 0,85 € (reg. 1,22)
const TUBORG = "tuborg-svetlo-pivo-6x05l-4426"; // »Svetlo pivo Tuborg« 6,20 €
const BUDWEISER = "budweiser-brezalkoholno-pivo-05l-4426"; // 1,29 €
const COCONUT = "bio-kokosovo-olje-spar-natur-pur-400ml-4426"; // 4,29 € for 400 ml → 10,73 €/l
const OLIVE = "ekstra-devisko-oljcno-olje-avantgarde-gea-1l-4426"; // 14,99 €, 1 l
const PUMPKIN = "fram-stajersko-prekmursko-bucno-olje-05l-4426"; // 9,59 €, 0,5 l → 19,18 €/l

describe("R4-4: a capitalised descriptor is not a brand", () => {
  const beers = () => ledger([[BUDWEISER, 129], [TUBORG, 620], [HEINEKEN, 109, 149]]);
  it("»Heineken Svetlo«: »Svetlo« (also in Laško's name) does not name »Svetlo pivo Tuborg«", () => {
    expect(money("- Heineken Svetlo, 0,5 l: 1,09 € s kartico SPAR plus, 2,18 €/l.", beers())).toEqual([]);
  });
  it("a swapped price on Heineken is still blocked", () => {
    expect(money("- Heineken Svetlo, 0,5 l: 6,20 € s kartico SPAR plus.", beers())).not.toEqual([]);
    expect(money("Svetlo pivo Tuborg stane 1,09 €.", beers())).not.toEqual([]);
  });
});

describe("R4-4: a brand several named products share names all of them", () => {
  const beers = () => ledger([[TUBORG, 620], [HEINEKEN, 109, 149], [HEINEKEN_00, 85, 122]]);
  it("»Heineken 0,5 l za 1,09 €« after Tuborg is Heineken's price, not Tuborg's", () => {
    expect(money("Med karticami so še Tuborg 6 × 0,5 l za 6,20 € (5 + 1 gratis), Heineken 0,5 l za 1,09 € (prej 1,49 €).", beers())).toEqual([]);
  });
  it("another brand's price on »Heineken« is still blocked", () => {
    expect(money("Med karticami so še Tuborg 6 × 0,5 l za 6,20 €, Heineken 0,5 l za 6,20 €.", beers())).not.toEqual([]);
    expect(money("Heineken stane 6,20 €.", beers())).not.toEqual([]);
  });
});

describe("R4-4: a product name does not run across a price", () => {
  const oils = () => ledger([[COCONUT, 429, 598], [OLIVE, 1499], [PUMPKIN, 959]]);
  it("»Bio kokosovo olje (10,73 €/l), Ekstra deviško oljčno olje …«: the unit price is the coconut oil's", () => {
    expect(money("Med drugimi olji v katalogu so Bio kokosovo olje (10,73 €/l), Ekstra deviško oljčno olje Avantgarde (14,99 €/l) in Štajersko prekmursko bučno olje 0,5 l (19,18 €/l).", oils())).toEqual([]);
  });
  it("a unit price of another oil is still blocked", () => {
    expect(money("Med drugimi olji v katalogu so Bio kokosovo olje (19,18 €/l), Ekstra deviško oljčno olje Avantgarde (14,99 €/l).", oils())).not.toEqual([]);
  });
});

describe("R4-4: a variant the catalog lists for a product names that product too", () => {
  it("»Kava v zrnu Segafredo (Selezione Crema ali Selezione Espresso)« at 19,99 € is the SPAR product, not only Despar's Selezione Crema", () => {
    expect(money("- Kava v zrnu Segafredo (Selezione Crema ali Selezione Espresso) stane 19,99 € s kartico SPAR plus, redna cena je 26,99 €.", BEANS())).toEqual([]);
    expect(money("- Segafredo Selezione Crema v zrnu, 1 kg: 19,99 € s SPAR plus (prej 26,99 €).", BEANS())).toEqual([]);
    expect(money("Kava v zrnu Segafredo Selezione Crema stane 21,59 € v Despar Koper.", BEANS())).toEqual([]);
  });
  it("a price of neither, or another product's, is still blocked", () => {
    const l = ledger([[SEGAFREDO, 1999, 2699], [SEGAFREDO_CREMA, 2159, 2699], [BARCAFFE, 719]]);
    expect(money("Kava v zrnu Segafredo Selezione Crema stane 17,99 €.", l)).not.toEqual([]);
    expect(money("Kava v zrnu Segafredo Selezione Crema stane 7,19 €.", l)).not.toEqual([]);
    expect(money("Barcaffé Classic mleta kava XXL stane 19,99 €.", l)).not.toEqual([]);
  });
});
