/**
 * Review findings H2 (list claims without a receipt), H3 (derived money amounts), M5 (validity dates) and L3
 * (forbidden phrases) of the core validator, with the reviewer's own inputs, plus the renderer-owned confirmations.
 */
import { describe, expect, it } from "vitest";
import type { ListReceipt, ListOpKind } from "@/lib/assistant/v2/contracts";
import { FactLedger } from "@/lib/assistant/v2/core/facts";
import type { ListOp } from "@/lib/assistant/v2/core/listOps";
import { receiptConfirmations } from "@/lib/assistant/v2/core/renderer";
import { type TouchedOp, validateAnswer } from "@/lib/assistant/v2/core/validator";

const AS_OF = "2026-12-07";

function ledgerOf(userText = "Kaj je v akciji?"): FactLedger {
  const l = new FactLedger(AS_OF, [userText]);
  l.add([
    { kind: "price", productId: "m", offerId: "o-m", cents: 119, label: "price" },
    { kind: "price", productId: "b", offerId: "o-b", cents: 249, label: "price" },
    { kind: "price", productId: "b", offerId: "o-b", cents: 311, label: "regular" },
    { kind: "percent", productId: "b", offerId: "o-b", value: 20 },
    { kind: "date", ref: "o-m", iso: "2026-12-01", label: "valid_from" },
    { kind: "date", ref: "o-m", iso: "2026-12-14", label: "valid_to" },
    { kind: "date", ref: "o-b", iso: "2026-12-01", label: "valid_from" },
    { kind: "date", ref: "o-b", iso: "2026-12-14", label: "valid_to" },
    { kind: "price", productId: "k", offerId: "o-k", cents: 599, label: "price" },
    { kind: "date", ref: "o-k", iso: "2026-12-10", label: "valid_from" },
    { kind: "date", ref: "o-k", iso: "2026-12-20", label: "valid_to" },
  ]);
  l.addName("m", "Mleko 1 l");
  l.addName("b", "Maslo 250 g");
  l.addName("k", "Kava 500 g");
  return l;
}

/** The budget turn of the review: "Imam 5 evrov", a basket of 8,00 €, so the remainder is −3,00 €. */
function budgetLedger(): FactLedger {
  const l = ledgerOf("Imam 5 evrov. Kaj lahko kupim?");
  l.add([
    { kind: "total", ref: "budget", cents: 500, label: "budget" },
    { kind: "total", ref: "total", cents: 800, label: "total" },
    { kind: "total", ref: "remaining", cents: -300, label: "remaining_budget" },
  ]);
  return l;
}

function check(text: string, opts: { ledger?: FactLedger; touched?: TouchedOp[] } = {}) {
  const touched = opts.touched ?? [];
  return validateAnswer(text, { ledger: opts.ledger ?? ledgerOf(), appliedOps: new Set(touched.map((t) => t.op)), touched });
}
const blocked = (text: string, opts?: Parameters<typeof check>[1]) => check(text, opts).violations.length > 0;
const reasons = (text: string, opts?: Parameters<typeof check>[1]) => check(text, opts).violations.map((v) => v.reason).join(" | ");

describe("H2: list-change claims need a receipt for the same product and op kind", () => {
  it.each([
    "Ni problema, dodal sem mleko na seznam.",
    "Mleko sem ti dal na seznam.",
    "Mleko in maslo sta zdaj na tvojem seznamu.",
    "Maslo sem umaknil s seznama in seznam počistil.",
    "Količino mleka sem povečal na 5.",
  ])("blocks without any receipt: %s", (text) => {
    const v = check(text);
    expect(v.violations.length).toBeGreaterThan(0);
    expect(v.violations[0].reason).toContain("action claimed without an applied receipt");
  });

  it("blocks a claim about a product the receipt did not touch", () => {
    expect(blocked("Mleko in maslo sta zdaj na tvojem seznamu.", { touched: [{ op: "add", productIds: ["m"] }] })).toBe(true);
  });

  it("blocks a claim of another op kind than the receipt", () => {
    expect(blocked("Maslo sem umaknil s seznama.", { touched: [{ op: "add", productIds: ["b"] }] })).toBe(true);
  });

  it.each(["Tega nisem dodal, ker ga v priloženih katalogih ni.", "Ali dodam mleko na seznam?", "Lahko ti ga dodam na seznam."])("does not treat as a claim: %s", (text) => {
    const v = check(text);
    expect(v.violations).toEqual([]);
    expect(v.claims).toEqual([]);
  });

  it("accepts a claim backed by a receipt for that product and reports it as a claim sentence", () => {
    const v = check("Mleko sem dodal na seznam.", { touched: [{ op: "add", productIds: ["m"] }] });
    expect(v.violations).toEqual([]);
    expect(v.claims).toEqual(["Mleko sem dodal na seznam."]);
  });
});

describe("H2: renderer-owned confirmations (tikanje)", () => {
  const names = new Map([
    ["m", "Mleko 1 l"],
    ["b", "Maslo 250 g"],
  ]);
  const receipt = (i: number, op: ListOpKind, applied = true): ListReceipt => ({
    opId: `t1:${i}`,
    turnId: "t1",
    op,
    applied,
    before: { lineCount: 0, packCount: 0, sha: "" },
    after: { lineCount: 0, packCount: 0, sha: "" },
    lines: [],
  });
  const op = (o: ListOpKind, pid = "", packs = 0, replaces = ""): ListOp => ({ op: o, product_id: pid, replaces_product_id: replaces, packs });

  it("names the products of consecutive same-kind ops in one sentence and skips refused receipts", () => {
    const ops = new Map([
      ["t1:0", op("add", "m", 2)],
      ["t1:1", op("add", "b")],
      ["t1:2", op("remove", "m")],
      ["t1:3", op("replace", "m", 0, "b")],
      ["t1:4", op("clear")],
    ]);
    const out = receiptConfirmations([receipt(0, "add"), receipt(1, "add"), receipt(2, "remove", false), receipt(3, "replace"), receipt(4, "clear")], ops, names);
    expect(out).toEqual(["Na seznam sem dodal: Mleko 1 l (2×), Maslo 250 g (1×).", "Na seznamu sem zamenjal Maslo 250 g z izdelkom Mleko 1 l.", "Seznam sem izpraznil."]);
  });

  it("falls back to the generic sentence when the op of a receipt is unknown", () => {
    expect(receiptConfirmations([receipt(0, "add")], new Map(), names)).toEqual(["Seznam sem dopolnil."]);
  });
});

describe("H3: every money amount binds to the right fact", () => {
  it("blocks a positive remainder when the budget is exceeded", () => {
    expect(reasons("Od 5,00 € ti ostane še 3,00 €.", { ledger: budgetLedger() })).toContain("the budget is exceeded, nothing remains");
  });

  it("accepts the over-budget wording with the exact excess", () => {
    expect(check("Skupaj 8,00 €, kar presega tvoj proračun 5,00 € za 3,00 €.", { ledger: budgetLedger() }).violations).toEqual([]);
  });

  it("blocks prices swapped between products and accepts the right ones", () => {
    expect(check("Mleko stane 2,49 €, maslo pa 1,19 €.").violations).toHaveLength(2);
    expect(check("Mleko stane 1,19 €, maslo pa 2,49 €.").violations).toEqual([]);
  });

  it("checks every amount of a sentence, not only the first", () => {
    expect(reasons("Skupaj 8,00 €, s kartico SPAR plus pa samo 1,19 €.", { ledger: budgetLedger() })).toBe("amount is not the calculated total: 1,19");
  });

  it("a user number counts only as a budget, never as a product price", () => {
    expect(blocked("Maslo stane 5,00 €.", { ledger: budgetLedger() })).toBe(true);
  });

  it.each(["Skupaj je to dvanajst evrov.", "Prihraniš petdeset odstotkov.", "Skupaj bo 12, torej ostane 7."])("blocks invented amounts in words or bare numbers: %s", (text) => {
    expect(blocked(text, { ledger: budgetLedger() })).toBe(true);
  });

  it("accepts the right amount in words", () => {
    expect(check("Skupaj je to osem evrov.", { ledger: budgetLedger() }).violations).toEqual([]);
  });
});

describe("M5: validity dates and 'current' wording", () => {
  it("blocks a month-name date that is not the offer's validity date", () => {
    expect(reasons("Maslo je trenutno v akciji, ponudba velja do 24. decembra.")).toContain("date is not a validity date of this offer");
  });

  it("accepts the offer's own date written with a month name", () => {
    expect(check("Maslo je trenutno v akciji, ponudba velja do 14. decembra.").violations).toEqual([]);
  });

  it("blocks 'current' wording for an offer that only starts later", () => {
    expect(reasons("Kava je trenutno v akciji.")).toContain("described as current but is upcoming");
    expect(check("Kava bo v akciji od 10. decembra.").violations).toEqual([]);
  });
});

describe("L3: 'not in the supplied catalogs' is allowed, 'SPAR does not sell' is not", () => {
  it.each(["Mleka ni v ponudbi priloženih katalogov.", "Tega izdelka v katalogih nimamo."])("allows: %s", (text) => {
    expect(check(text).violations).toEqual([]);
  });

  it.each(["SPAR tega ne prodaja.", "Spar nima tega izdelka."])("blocks: %s", (text) => {
    expect(blocked(text)).toBe(true);
  });
});
