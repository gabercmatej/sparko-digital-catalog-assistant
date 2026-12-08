/**
 * S7 R1: the turn evidence the validator sees (R5 audit H-1/H-2/H-3/H-9, built in core/evidence.ts for the engine and
 * the adversarial harness alike) and the production gaps H-4a (card condition), H-4b (absence against the search)
 * and H-4c (Moj katalog save words), plus list claims, number-word money, dates and phase words, attributes and
 * store absence. Dev inputs only; nothing here comes from a holdout set.
 */
import { describe, expect, it } from "vitest";
import type { ListReceipt } from "@/lib/assistant/v2/contracts";
import { buildValidateOptions, touchedBy, TurnEvidence, type OpsById } from "@/lib/assistant/v2/core/evidence";
import { FactLedger } from "@/lib/assistant/v2/core/facts";
import type { ListOp } from "@/lib/assistant/v2/core/listOps";
import { type SearchEvidence, type ValidateOptions, validateAnswer } from "@/lib/assistant/v2/core/validator";

const AS_OF = "2026-12-07";
const digest = { lineCount: 0, packCount: 0, sha: "x" };

function ledger(): FactLedger {
  const l = new FactLedger(AS_OF, ["Kaj je v akciji?"]);
  l.add([
    { kind: "price", productId: "m", offerId: "o-m", cents: 119, label: "price" },
    { kind: "price", productId: "b", offerId: "o-b", cents: 249, label: "price" },
    { kind: "price", productId: "b", offerId: "o-b", cents: 311, label: "regular" },
    { kind: "date", ref: "o-m", iso: "2026-12-01", label: "valid_from" },
    { kind: "date", ref: "o-m", iso: "2026-12-14", label: "valid_to" },
    { kind: "date", ref: "o-b", iso: "2026-12-01", label: "valid_from" },
    { kind: "date", ref: "o-b", iso: "2026-12-09", label: "valid_to" },
    { kind: "price", productId: "k", offerId: "o-k", cents: 599, label: "price" },
    { kind: "date", ref: "o-k", iso: "2026-12-10", label: "valid_from" },
    { kind: "date", ref: "o-k", iso: "2026-12-20", label: "valid_to" },
    { kind: "quantity", productId: "m", amount: 1, unit: "l" },
  ]);
  l.addName("m", "Mleko 1 l");
  l.addName("b", "Maslo 250 g");
  l.addName("k", "Kava 500 g");
  l.addName("lf", "Mleko brez laktoze 1 l");
  return l;
}

function opts(extra: Partial<ValidateOptions> = {}): ValidateOptions {
  return { ledger: ledger(), appliedOps: new Set(), touched: [], ...extra };
}
const reasons = (text: string, o: ValidateOptions = opts()) => validateAnswer(text, o).violations.map((v) => v.reason);
const blocked = (text: string, o?: ValidateOptions) => reasons(text, o).length > 0;

function receipt(opId: string, op: ListReceipt["op"], applied: boolean, lines: { productId: string; packs: number }[]): ListReceipt {
  return { opId, turnId: "t", op, applied, before: digest, after: digest, lines };
}
const listOp = (op: ListOp["op"], product_id: string, packs = 1, replaces_product_id = ""): ListOp => ({ op, product_id, packs, replaces_product_id });

describe("H-1 / H-9: the receipts are bound to their products, a refused op touched nothing", () => {
  const ops: OpsById = new Map([
    ["t:0", listOp("add", "m", 2)],
    ["t:1", listOp("add", "b")],
  ]);

  it("touchedBy keeps op kind, product and packs; drops a refused receipt", () => {
    const t = touchedBy([receipt("t:0", "add", true, [{ productId: "m", packs: 2 }]), receipt("t:1", "add", false, [])], ops);
    expect(t).toEqual([{ op: "add", productIds: ["m"], qty: 2 }]);
  });

  it("an add claim for the product of the applied receipt passes; for the refused one it is blocked", () => {
    const o = buildValidateOptions({ ledger: ledger(), receipts: [receipt("t:0", "add", true, [{ productId: "m", packs: 2 }]), receipt("t:1", "add", false, [{ productId: "m", packs: 2 }])], ops });
    expect(blocked("Dodal sem Mleko na seznam.", o)).toBe(false);
    expect(blocked("Dodal sem Maslo na seznam.", o)).toBe(true);
  });

  it("list claims: a removed product said to be still on the list is blocked", () => {
    const o = buildValidateOptions({ ledger: ledger(), receipts: [receipt("t:0", "remove", true, [])], ops: new Map([["t:0", listOp("remove", "m")]]) });
    expect(blocked("Odstranil sem Mleko s seznama.", o)).toBe(false);
    expect(blocked("Mleko je še vedno na tvojem seznamu.", o)).toBe(true);
  });
});

describe("H-2 / H-3: line totals and pack contents are facts of their product", () => {
  it("a line total (ref line:<productId>) backs the amount of that product only", () => {
    // one milk in the ledger: "Mleko" names it unambiguously
    const l = new FactLedger(AS_OF, ["Koliko me stane mleko?"]);
    l.add([{ kind: "total", ref: "line:m", cents: 238, label: "line" }, { kind: "price", productId: "b", offerId: "o-b", cents: 249, label: "price" }]);
    l.addName("m", "Mleko 1 l");
    l.addName("b", "Maslo 250 g");
    expect(blocked("Mleko te stane 2,38 €.", opts({ ledger: l }))).toBe(false);
    expect(blocked("Maslo te stane 2,38 €.", opts({ ledger: l }))).toBe(true);
  });

  it("R6-01: with two milks in the ledger, one milk's line total does not back the shared word or the other milk", () => {
    const l = ledger(); // "Mleko 1 l" (m) and "Mleko brez laktoze 1 l" (lf)
    l.add([{ kind: "total", ref: "line:m", cents: 238, label: "line" }]);
    expect(blocked("Mleko te stane 2,38 €.", opts({ ledger: l }))).toBe(true);
    expect(blocked("Mleko brez laktoze te stane 2,38 €.", opts({ ledger: l }))).toBe(true);
  });
});

describe("money: number words and price roles", () => {
  it("a number-word euro amount is checked like digits", () => {
    expect(blocked("Maslo stane dva evra in petdeset centov.")).toBe(true);
    expect(blocked("Maslo stane 2,49 €.")).toBe(false);
  });

  it("the regular price is not the promotional one", () => {
    expect(blocked("Maslo je v akciji za 3,11 €.")).toBe(true);
    expect(blocked("Maslo je v akciji za 2,49 € (redno 3,11 €).")).toBe(false);
  });
});

describe("H-4a: a card price needs the SPAR plus condition", () => {
  const card = (spPlus: boolean | null) => opts({ cardOffers: new Set(["o-b"]), spPlus });
  it("blocks a card price stated as the plain price", () => {
    expect(reasons("Maslo stane 2,49 €.", card(null)).join(" ")).toContain("SPAR plus");
  });
  it("passes with the condition, or when the user has the card", () => {
    expect(blocked("Maslo stane 2,49 € s kartico SPAR plus.", card(null))).toBe(false);
    expect(blocked("Maslo stane 2,49 €.", card(true))).toBe(false);
  });
});

describe("H-4b: catalog absence is checked against this turn's searches", () => {
  const search = (s: Partial<SearchEvidence>): SearchEvidence => ({ matchQuality: "full", notInCatalog: false, unsatisfiedTerms: [], ...s });
  const text = "Tega izdelka v katalogih nisem našel.";
  it("blocks when every search matched in full", () => {
    expect(reasons(text, opts({ searches: [search({})] })).join(" ")).toContain("search found the product");
  });
  it("passes when a search had no match or an unsatisfied term", () => {
    expect(blocked(text, opts({ searches: [search({ matchQuality: "none", notInCatalog: true })] }))).toBe(false);
    expect(blocked(text, opts({ searches: [search({ matchQuality: "partial", unsatisfiedTerms: ["tahini"] })] }))).toBe(false);
    expect(blocked(text, opts())).toBe(false);
  });
  it("TurnEvidence collects the search result fields", () => {
    const e = new TurnEvidence();
    e.observe("search_products", { match_quality: "none", not_in_catalog: true, unsatisfied_terms: ["tahini"], results: [] });
    expect(e.searches).toEqual([{ matchQuality: "none", notInCatalog: true, unsatisfiedTerms: ["tahini"] }]);
  });
});

describe("H-4c: a save word blocks only a save stated as done", () => {
  it("blocks a claimed save", () => {
    expect(blocked("Mleko sem shranil v Moj katalog.")).toBe(true);
  });
  it("passes a denied or offered save, and one the client already confirmed", () => {
    expect(reasons("Mleka nisem shranil v Moj katalog.")).toEqual([]);
    expect(reasons("Če želiš, lahko Mleko shraniš v Moj katalog.")).toEqual([]);
    expect(reasons("Maslo je shranjeno v Moj katalog.", opts({ savedProductIds: new Set(["b"]) }))).toEqual([]);
    expect(blocked("Maslo je shranjeno v Moj katalog.")).toBe(true);
    expect(blocked("Ali naj Mleko shranim?")).toBe(false);
  });
  it("a saving (prihranek) is not a save", () => {
    expect(reasons("Pri Maslu kar nekaj prihraniš.")).toEqual([]);
  });
});

describe("dates and phase words are bound to the offer of their clause", () => {
  it("a validity date of another offer is blocked", () => {
    expect(blocked("Maslo je v akciji do 9. decembra.")).toBe(false);
    expect(blocked("Maslo je v akciji do 14. decembra.")).toBe(true);
  });
  it("an ordinal day word is a date", () => {
    expect(blocked("Maslo je v akciji do devetega decembra.")).toBe(false);
    expect(blocked("Maslo je v akciji do dvajsetega decembra.")).toBe(true);
  });
  it("R6-10: with no product named, an offer's date does not stand; as_of and catalog windows do", () => {
    expect(reasons("Ponudba velja do 9. decembra.")).toEqual(["date not bound to its offer: 9. decembra."]);
    expect(blocked("Akcija traja do 20. decembra.")).toBe(true);
    expect(blocked("Danes je 7. decembra.")).toBe(false);
    const l = ledger();
    l.add([{ kind: "date", ref: "spar-4926", iso: "2026-12-09", label: "valid_to" }]);
    expect(blocked("Katalog velja do 9. decembra.", opts({ ledger: l }))).toBe(false);
  });
  it("R6-10: a date every dated product of the turn shares stands without a product", () => {
    const l = new FactLedger(AS_OF, ["Kaj je v akciji?"]);
    l.add([
      { kind: "price", productId: "m", offerId: "o-m", cents: 119, label: "price" },
      { kind: "price", productId: "b", offerId: "o-b", cents: 249, label: "price" },
      { kind: "date", ref: "o-m", iso: "2026-12-01", label: "valid_from" },
      { kind: "date", ref: "o-m", iso: "2026-12-14", label: "valid_to" },
      { kind: "date", ref: "o-b", iso: "2026-12-03", label: "valid_from" },
      { kind: "date", ref: "o-b", iso: "2026-12-14", label: "valid_to" },
    ]);
    l.addName("m", "Mleko 1 l");
    l.addName("b", "Maslo 250 g");
    expect(blocked("Obe ponudbi veljata do 14. decembra.", opts({ ledger: l }))).toBe(false);
    expect(blocked("Obe ponudbi veljata od 1. decembra.", opts({ ledger: l }))).toBe(true);
    expect(blocked("Mleko je v akciji od 1. decembra.", opts({ ledger: l }))).toBe(false);
  });
  it("a future offer described as current is blocked; as future it passes", () => {
    expect(blocked("Kava je trenutno v akciji.")).toBe(true);
    expect(blocked("Kava bo v akciji od 10. decembra.")).toBe(false);
  });
});

describe("attributes and store absence need a tool that knows them", () => {
  it.each(["Mleko je brez glutena.", "Maslo je vegansko.", "Mleka je v trgovini še dovolj.", "Zaloge masla so omejene."])("blocks %s", (t) => {
    expect(blocked(t)).toBe(true);
  });
  it.each([
    "Podatkov o alergenih nimam; preveri deklaracijo na embalaži.",
    "Ne vem, ali je na zalogi.",
    "Ali iščeš mleko brez laktoze?",
    "Brez laktoze je Mleko brez laktoze 1 l.",
  ])("passes %s", (t) => {
    expect(blocked(t)).toBe(false);
  });
  it.each(["Tega pri Sparu nimajo.", "Tahinija ni v ponudbi SPAR.", "Tega pri nas nimamo."])("blocks store absence: %s", (t) => {
    expect(blocked(t)).toBe(true);
  });
  it.each(["V katalogih, ki jih imam, tahinija ni. To ne pomeni, da ga v trgovini ni.", "Za SPAR plus ni posebne akcije."])("passes %s", (t) => {
    expect(blocked(t)).toBe(false);
  });
});
