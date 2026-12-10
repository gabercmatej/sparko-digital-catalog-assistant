import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

// Re-review M3 R-1: an S8 lead ("manj kot", "ne več kot", "kvečjemu", "N € ali manj") is a session budget only when the
// clause is plausibly the shopper's own spending limit. A different verb (saving, paying, getting back, "pride",
// "znese"), a non-goods money noun (delivery, voucher, elsewhere), any question, or a unit noun next to the amount
// ("€ kila", "liter manj kot 1 €") sets none, as in production 76a3d43, which had none of these leads.
const NOT_A_SHOPPING_LIMIT: [string, number][] = [
  // The reviewer's five inputs.
  ["privarčujem manj kot 2 €", 200],
  ["a pride to manj kot 5 €?", 500],
  ["dostava manj kot 5 €", 500],
  ["plačal sem manj kot 2 €", 200],
  ["manj kot 5 € kila", 500],
  // No diacritics.
  ["privarcujem manj kot 2 eur", 200],
  ["placal sem manj kot 2 eur", 200],
  ["dostava ne vec kot 5 eur", 500],
  ["a pride to manj kot 5 eur", 500],
  // Numbers as words.
  ["placal sem manj kot dva evra", 200],
  ["manj kot pet evrov kila", 500],
  ["dostava manj kot pet evrov", 500],
  // Question forms.
  ["a pride manj kot 5 evrov?", 500],
  ["manj kot 1 € stane mleko?", 100],
  ["cena manj kot 1 €?", 100],
  ["manj kot 5 € je to?", 500],
  ["mleko manj kot 2 €?", 200],
  // Another subject or verb: saving, paying, spending, getting back, what it comes to.
  ["prišparam manj kot 2 €", 200],
  ["to se mi ne splača, privarčujem manj kot 1 €", 100],
  ["to pride manj kot 5 €", 500],
  ["znese manj kot 5 €", 500],
  ["običajno porabim manj kot 20 €", 2000],
  ["dobim manj kot 2 € nazaj", 200],
  ["sem plačala kvečjemu 3 €", 300],
  ["plačamo 10 € ali manj", 1000],
  // Delivery, vouchers, elsewhere.
  ["poštnina kvečjemu 3 €", 300],
  ["bon manj kot 30 €", 3000],
  ["drugje manj kot 2 €", 200],
  // A unit noun next to the amount.
  ["meso manj kot 10 eur kg", 1000],
  ["liter manj kot 1 €", 100],
  ["sir manj kot 8 € kilogram", 800],
  ["manj kot 2 € liter", 200],
];

describe("S8 M3 R-1: comparison amounts that are not the shopper's own limit set no session budget", () => {
  it.each(NOT_A_SHOPPING_LIMIT)("%s", (q) => {
    const f = interpretFollowUp(q, emptyState());
    expect(f.constraints.budgetCents, q).toBeUndefined();
    expect(f.kinds, q).not.toContain("budget");
  });
});

describe("S8 M3 R-1: the ledger reads no budget fact from the same inputs", () => {
  it.each(NOT_A_SHOPPING_LIMIT)("%s", (q, cents) => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText(q);
    expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === cents), q).toBe(false);
  });
});

describe("S8 M3 R-1: a shopper's own limit with an S8 lead stays a budget", () => {
  it.each([
    ["rabim sir manj kot 5 €", 500],
    ["iščem kosilo za 4 osebe manj kot 20 €", 2000],
    ["kosilo naj bo manj kot 10 €", 1000],
    ["rad bi kupil sir manj kot 5 €", 500],
    ["mleko in kruh, vse skupaj ne več kot 10 €", 1000],
  ] as const)("%s", (q, cents) => {
    expect(interpretFollowUp(q, emptyState()).constraints.budgetCents, q).toBe(cents);
  });
});
