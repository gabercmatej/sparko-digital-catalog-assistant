import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { extractClaims, sentenceEnd, splitSentences, validateSentence, validateText } from "@/lib/assistant/v2/validator";

const PID = "sopek-nageljnov-4426";
const OID = "offer-sopek-nageljnov-4426";

function ledger(): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  l.addResult({
    facts: [
      { kind: "price", productId: PID, offerId: OID, cents: 399, label: "price" },
      { kind: "percent", productId: PID, offerId: OID, value: 25 },
      { kind: "date", ref: OID, iso: "2026-11-03", label: "valid_to" },
      { kind: "total", ref: "basket", cents: 1250, label: "total" },
    ],
    productIds: [PID],
    offerIds: [OID],
  });
  return l;
}

const values = (s: string, kind: string) => extractClaims(s).filter((c) => c.kind === kind).map((c) => c.value);

describe("extractClaims", () => {
  it("parses money in every Slovenian form", () => {
    expect(values("Stane 1,99 €.", "money")).toEqual([199]);
    expect(values("Cena je € 2,49.", "money")).toEqual([249]);
    expect(values("Skupaj 12 evrov.", "money")).toEqual([1200]);
    expect(values("Le 199 centov.", "money")).toEqual([199]);
  });

  it("parses dates with and without a year", () => {
    expect(values("Velja do 28. 10.", "date")).toEqual(["--10-28"]);
    expect(values("Velja do 28. oktobra.", "date")).toEqual(["--10-28"]);
    expect(values("Velja do 3. novembra 2026.", "date")).toEqual(["2026-11-03"]);
    expect(values("Velja do 2026-11-03.", "date")).toEqual(["2026-11-03"]);
  });

  it("parses percent, quantity, count and page", () => {
    expect(values("Popust je 25 %.", "percent")).toEqual([25]);
    const q = extractClaims("Pakiranje 500 g.").find((c) => c.kind === "quantity");
    expect(q).toMatchObject({ value: 500, unit: "g" });
    expect(values("Našel sem 3 izdelke.", "count")).toEqual([3]);
    expect(values("Je na stran 12.", "page").length + values("Je na 12. strani.", "page").length).toBeGreaterThan(0);
  });

  it("reads 'na strani 19 kataloga' as a page, not a count of catalogs", () => {
    const claims = extractClaims("Traminec je na strani 19 kataloga.");
    expect(claims.filter((c) => c.kind === "page").map((c) => c.value)).toEqual(["19"]);
    expect(claims.filter((c) => c.kind === "count")).toEqual([]);
    expect(values("Našel sem 2 kataloga.", "count")).toEqual([2]);
  });

  it("reads abbreviated page forms as pages (str. 6, stran: 6, stran št. 6)", () => {
    for (const s of ["Listerine najdeš na str. 6 kataloga MEGA SPAR.", "Stran: 6 kataloga MEGA SPAR.", "Je na strani št. 6 kataloga."]) {
      const claims = extractClaims(s);
      expect(claims.filter((c) => c.kind === "page").map((c) => c.value)).toEqual(["6"]);
      expect(claims.filter((c) => c.kind === "count")).toEqual([]);
    }
    expect(values("Imam 6 kataloga.", "count")).toEqual([6]);
  });

  it("does not read a price as a date or count", () => {
    const kinds = extractClaims("Stane 3,99 €.").map((c) => c.kind);
    expect(kinds).toEqual(["money"]);
  });
});

describe("validateSentence / validateText", () => {
  it("accepts numbers backed by tool facts", () => {
    const l = ledger();
    expect(validateSentence("Sopek stane 3,99 €, kar je 25 % ceneje.", l)).toEqual([]);
    expect(validateSentence("Akcija velja do 3. 11.", l)).toEqual([]);
    expect(validateSentence("Skupaj znaša 12,50 €.", l)).toEqual([]);
  });

  it("rejects invented numbers with a Slovenian reason", () => {
    const l = ledger();
    const v = validateSentence("Sopek stane 2,49 €.", l);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ kind: "money", value: 249, reason: "znesek ni v rezultatih orodij" });
    expect(validateSentence("Popust je 40 %.", l)[0]?.reason).toBe("odstotek ni v rezultatih orodij");
    expect(validateSentence("Velja do 9. 12.", l)[0]?.reason).toBe("datum ni v rezultatih orodij");
    expect(validateSentence("Je na strani 77.", l)[0]?.reason).toBe("stran ni v rezultatih orodij");
  });

  it("accepts numbers the user said", () => {
    const l = ledger();
    l.addUserText("Imam 15 € proračuna.");
    expect(validateSentence("Za 15 € lahko kupiš sopek.", l)).toEqual([]);
  });

  it("validateText checks every sentence", () => {
    const l = ledger();
    expect(validateText("Stane 3,99 €. Prej 5,99 €.", l)).toHaveLength(1);
  });
});

describe("sentenceEnd", () => {
  it("waits for the next character before confirming a boundary", () => {
    expect(sentenceEnd("Stane 3,99 €.")).toBe(-1);
    expect(sentenceEnd("Stane 3,99 €. V")).toBeGreaterThan(0);
  });

  it("treats a newline as a boundary", () => {
    expect(sentenceEnd("Prva vrstica\nDruga")).toBeGreaterThan(0);
  });

  it("does not split numeric dates or abbreviations", () => {
    expect(sentenceEnd("Velja do 28. 10. ")).toBe(-1);
    expect(sentenceEnd("Na primer npr. sadje")).toBe(-1);
  });

  it("does not split on a decimal comma or a colon in a line", () => {
    expect(sentenceEnd("Cena: 3,99")).toBe(-1);
  });

  it("splitSentences keeps the text intact", () => {
    const t = "Prvi stavek. Drugi stavek! Tretji?";
    expect(splitSentences(t).join("")).toBe(t);
    expect(splitSentences(t).length).toBe(3);
  });
});

describe("catalog codes", () => {
  it("extracts catalog codes and accepts only known ones", () => {
    expect(values("V katalogu 44/26 je akcija.", "catalog")).toEqual(["4426"]);
    expect(values("Cena 1,19 €/l.", "catalog")).toEqual([]);
    const l = ledger();
    expect(validateSentence("Ponudba je iz kataloga 44/26.", l)).toEqual([]);
    expect(validateSentence("Ponudba je iz kataloga 47/26.", l).length).toBe(1);
  });
});
