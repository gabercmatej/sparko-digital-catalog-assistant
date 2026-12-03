import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateText } from "@/lib/assistant/v2/validator";
import { getTool } from "@/lib/assistant/v2/tools";

// V4 validator corpus: real sentences from live answers (false positives seen in dev evals) and the swaps that must
// still be caught. Offline: catalog fixtures only.

const OCT30 = "2026-10-30";
const SKUTA = "prekmurska-domaca-skuta-1kg-4426"; // 5,69 € (regular 8,49 €)
const STRUKLJI = "domaci-skutni-struklji-zlato-polje-1kg-4426";
const BIO_SKUTA = "bio-skuta-kocjancic-500g-4426";
const NAVADNI = "navadni-jogurt-mu-pet-1kg-4426"; // 1,49 €
const SADNI = "sadni-jogurt-mu-tekoci-pet-1kg-4426"; // 1,74 € (regular 2,49 €)
const ATHENTIKOS = "jogurt-mu-athentikos-vedro-1kg-4426";
const OKI = "jogurt-oki-doki-zelene-doline-150g-4426";

function ledger(): TurnLedger {
  const l = new TurnLedger(OCT30);
  for (const id of [SKUTA, STRUKLJI, BIO_SKUTA, NAVADNI, SADNI, ATHENTIKOS, OKI]) l.addKnownOffer(id, `offer-${id}`);
  return l;
}

const flagged = (text: string) => validateText(text, ledger()).map((v) => `${v.raw} ${v.reason}`);

describe("validator corpus: overlapping product names (V4)", () => {
  it("a name that contains another product's words binds to the fuller name (no false positive)", () => {
    // "domača skuta" also names "Domači skutni štruklji"; "jogurt Mu" also names "Navadni jogurt Mu".
    expect(flagged("- Prekmurska domača skuta, 1 kg: 5,69 € (redna cena 8,49 €)")).toEqual([]);
    expect(flagged("Prekmurska domača skuta 1 kg stane 5,69 €.")).toEqual([]);
    expect(flagged("- Sadni jogurt Mu tekoči, 1 kg: 1,74 € (redna cena 2,49 €)")).toEqual([]);
    expect(flagged("Sadni jogurt Mu tekoči stane 1,74 €, navadni jogurt Mu pa 1,49 €.")).toEqual([]);
  });

  it("swaps between overlapping names are still caught (no false negative)", () => {
    expect(flagged("Domači skutni štruklji stanejo 5,69 €.")).toEqual(["5,69 € cena ne pripada izdelku"]);
    expect(flagged("Navadni jogurt Mu stane 1,74 €.")).toEqual(["1,74 € cena ne pripada izdelku"]);
    expect(flagged("- Navadni jogurt Mu, 1 kg: 1,74 € (redna cena 2,49 €)")).toEqual(["1,74 € cena ne pripada izdelku", "2,49 € cena ne pripada izdelku"]);
  });
});

const PERWOLL = "perwoll-detergent-gel-3l-4426"; // 15,99 € (redna 19,99 €), 5,33 €/l
const WEISSER = "weisser-riese-pranje-perila-gel-225l-4426"; // 12,49 € (redna 19,99 €), 5,55 €/l
const WHISKAS = "whiskas-macja-mokra-hrana-4x85g-4426"; // 4,96 €
const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (redna 1,55 €)
const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (redna 1,65 €)

async function compareLedger(): Promise<TurnLedger> {
  const t = getTool("compare_products")!;
  const parsed = t.parse({ product_ids: [PERWOLL, WEISSER] });
  if (!parsed.ok) throw new Error("parse");
  const r = await t.run(parsed.value, { userId: "u", conversationId: "c", turnId: "t", asOf: OCT30, spPlus: true, savedProductIds: [] } as never);
  if (!r.ok) throw new Error("compare_products failed");
  const l = new TurnLedger(OCT30);
  l.addResult(r);
  return l;
}

function offerLedger(asOf = OCT30, userText?: string): TurnLedger {
  const l = new TurnLedger(asOf);
  for (const id of [WHISKAS, SVEZE, TRAJNO]) l.addKnownOffer(id, `offer-${id}`);
  if (userText) l.addUserText(userText);
  return l;
}
const flaggedIn = (l: TurnLedger, text: string) => validateText(text, l).map((v) => `${v.raw} ${v.reason}`);

describe("validator corpus: comparisons, brands and lists (V4 round 2)", () => {
  it("a one-word brand binds its price; comparison pairs bind to the products named", async () => {
    const l = await compareLedger();
    for (const s of [
      "Perwoll stane 15,99 € (5,33 €/l), Weisser Riese pa 12,49 € (5,55 €/l).",
      "Na liter je cenejši Perwoll (5,33 €/l).",
      "Perwoll gel 3 l: 15,99 €, to je 5,33 € na liter.",
      "Weisser Riese je cenejši po ceni pakiranja (12,49 € proti 15,99 €), Perwoll pa na liter (5,33 € proti 5,55 €).",
      "Razlika je 3,50 €.",
      "Pri Perwollu prihraniš 0,22 € na liter.",
    ]) expect(flaggedIn(l, s), s).toEqual([]);
  });

  it("brand swaps and invented amounts are still caught", async () => {
    const l = await compareLedger();
    expect(flaggedIn(l, "Perwoll stane 12,49 €.")).toEqual(["12,49 € cena ne pripada izdelku"]);
    expect(flaggedIn(l, "Weisser Riese stane 15,99 €.")).toEqual(["15,99 € cena ne pripada izdelku"]);
    expect(flaggedIn(l, "Perwoll stane 13,99 €.")).toEqual(["13,99 € znesek ni v rezultatih orodij"]);
  });
});

describe("validator corpus: arithmetic the ledger can reproduce (V4 round 2)", () => {
  it("quantity × price, sums and savings of verified amounts pass", () => {
    for (const s of [
      "Dve pakiranji Whiskas stanejo 9,92 €.",
      "Sveže mleko: 2 × 1,19 € = 2,38 €.",
      "Sveže mleko in trajno Pomursko mleko skupaj staneta 2,18 €.",
      "Pri trajnem Pomurskem mleku prihraniš 0,66 €.",
    ]) expect(flaggedIn(offerLedger(), s), s).toEqual([]);
  });

  it("amounts without an arithmetic cue, or that no arithmetic reproduces, are still caught", () => {
    expect(flaggedIn(offerLedger(), "Whiskas stane 9,92 €.")).toEqual(["9,92 € znesek ni v rezultatih orodij"]);
    expect(flaggedIn(offerLedger(), "Dve pakiranji Whiskas stanejo 9,93 €.")).toEqual(["9,93 € znesek ni v rezultatih orodij"]);
    expect(flaggedIn(offerLedger(), "Sveže mleko in trajno Pomursko mleko skupaj staneta 2,19 €.")).toEqual(["2,19 € znesek ni v rezultatih orodij"]);
    expect(flaggedIn(offerLedger(), "Sveže mleko stane 0,99 €.")).toEqual(["0,99 € cena ne pripada izdelku"]);
  });
});

describe("validator: a budget amount is never a product's price (F-2)", () => {
  it("a budget the user typed, bound to a product as its price, is caught", () => {
    for (const user of ["imam 0,50 €", "do 3 €"]) {
      const amount = user.includes("3") ? "3,00 €" : "0,50 €";
      const l = offerLedger(OCT30, user);
      expect(flaggedIn(l, `Sveže mleko stane ${amount}.`), user).toEqual([`${amount} cena ne pripada izdelku`]);
      expect(flaggedIn(offerLedger(OCT30, user), `Whiskas: ${amount}`), user).toEqual([`${amount} cena ne pripada izdelku`]);
    }
  });

  it("a session budget bound to a product as its price is caught too", () => {
    const l = new TurnLedger(OCT30);
    l.addKnownOffer(SVEZE, `offer-${SVEZE}`);
    l.addState({ constraints: { budgetCents: 50 }, referents: { shown: [] } } as never);
    expect(flaggedIn(l, "Sveže mleko stane 0,50 €.")).toEqual(["0,50 € cena ne pripada izdelku"]);
  });

  it("the same amount as a total / budget still passes", () => {
    for (const s of ["Proračun je 0,50 €.", "Skupaj ti ostane 0,50 €.", "Imaš na voljo 0,50 €.", "Za 0,50 € žal ne najdem ničesar."]) {
      expect(flaggedIn(offerLedger(OCT30, "imam 0,50 €"), s), s).toEqual([]);
    }
    expect(flaggedIn(offerLedger(OCT30, "imam 0,50 €"), "Sveže mleko stane 1,19 €, od proračuna 0,50 € ti ne ostane nič.")).toEqual([]);
  });

  it("a budget that equals the bound product's own price passes", () => {
    expect(flaggedIn(offerLedger(OCT30, "imam 1,19 €"), "Sveže mleko stane 1,19 €.")).toEqual([]);
  });
});

describe("validator: unchecked price, percent and date forms (F-6)", () => {
  it("a bare decimal after a product and a colon, or after 'po', is checked", () => {
    expect(flaggedIn(offerLedger(), "Whiskas: 4,96.")).toEqual([]);
    expect(flaggedIn(offerLedger(), "Sveže mleko po 1,19.")).toEqual([]);
    expect(flaggedIn(offerLedger(), "Whiskas: 4,36.").length).toBe(1);
    expect(flaggedIn(offerLedger(), "Sveže mleko po 1,29.").length).toBe(1);
  });

  it("a hyphenated percent and 'pol cene' are checked against the ledger's discounts", () => {
    expect(flaggedIn(offerLedger(), "Trajno Pomursko mleko je na voljo s 40-odstotnim popustom.")).toEqual([]);
    expect(flaggedIn(offerLedger(), "Trajno Pomursko mleko je na voljo s 33-odstotnim popustom.").length).toBe(1);
    expect(flaggedIn(offerLedger(), "Sveže mleko je zdaj po pol cene.").length).toBe(1);
  });

  it("d/m dates after a validity word, or with a year, are checked; fractions are not dates", () => {
    expect(flaggedIn(offerLedger(), "Akcija velja do 30/11.").length).toBe(1);
    expect(flaggedIn(offerLedger(), "Rok: 30/11/2026.").length).toBe(1);
    expect(flaggedIn(offerLedger(), "Dodaj 1/2 skodelice mleka.")).toEqual([]);
    expect(flaggedIn(offerLedger(), "Ocena 4,5/5 in odprto ob 9:30.")).toEqual([]);
  });
});

describe("validator corpus: user-typed and today's dates (V4 round 2)", () => {
  it("dates the user typed, and today, may be repeated in neutral prose", () => {
    expect(flaggedIn(offerLedger(OCT30, "Kaj naj kupim za 1. november?"), "Za 1. november predlagam sveže mleko.")).toEqual([]);
    expect(flaggedIn(offerLedger("2026-12-03"), "Danes, 3. 12. 2026, ne velja noben katalog.")).toEqual([]);
  });

  it("but never prove that an offer is valid", () => {
    expect(flaggedIn(offerLedger(OCT30, "Kaj naj kupim za 1. november?"), "Akcija velja do 1. 11.")).toEqual(["1. 11. datum ne potrjuje veljavnosti ponudbe"]);
    expect(flaggedIn(offerLedger("2026-12-03"), "Ponudba za sveže mleko velja do 3. 12. 2026.")).toEqual(["3. 12. 2026 datum ne potrjuje veljavnosti ponudbe"]);
    expect(flaggedIn(offerLedger(OCT30), "Akcija velja do 7. 11.")).toEqual(["7. 11. datum ni v rezultatih orodij"]);
  });
});
