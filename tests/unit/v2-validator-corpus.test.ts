import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateText } from "@/lib/assistant/v2/validator";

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
