import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

// Re-review M3 N-2: an S8 lead ("manj kot", "ne več kot", "kvečjemu", "N € ali manj") sets a budget only on positive
// evidence that it is the shopper's own request: a request or cooking verb, an imperative, "naj bo", "bi kupil",
// "sem rekel", the budget named, or an elliptical goods / meal request with no finite verb and no other money noun.
// Everything else sets no deterministic budget, exactly as production 76a3d43 (which had none of these leads).
const NOT_THE_SHOPPERS_REQUEST: [string, number][] = [
  // The reviewer's three inputs.
  ["včeraj sem kupil sir za manj kot 3 €", 300],
  ["sosed ima manj kot 5 €", 500],
  ["pokojnina manj kot 700 €", 70000],
  // Past purchases and what someone had.
  ["zadnjič sem kupila kavo za manj kot 3 €. Je še v akciji?", 300],
  ["lani sem to kupil za manj kot 2 €", 200],
  ["imel sem manj kot 5 €", 500],
  ["vceraj sem kupil sir za manj kot 3 eur", 300],
  // Another subject.
  ["Lidl ima mleko manj kot 1 €", 100],
  ["račun kaže manj kot 5 €", 500],
  ["to nanese manj kot 5 €", 500],
  ["otrok poje za manj kot 5 €", 500],
  ["šef zahteva manj kot 50 €", 5000],
  ["za kavo dam manj kot 2 €", 200],
  ["v Hoferju mleko manj kot 1 €", 100],
  ["v Hoferju je mleko poceni, sir manj kot 5 €", 500],
  // Money that is no goods price, without a verb.
  ["parkirnina manj kot 2 €", 200],
  ["kazen ne več kot 40 €", 4000],
  ["žepnina kvečjemu 10 €", 1000],
  ["pocenitev manj kot 1 €", 100],
  ["najemnina 500 € ali manj", 50000],
  // Remarks.
  ["super, manj kot 5 €", 500],
  ["hvala, to je res poceni, manj kot 5 €", 500],
  ["manj kot 5 € se mi zdi poceni", 500],
  ["kolko stane, manj kot 5 €", 500],
  // Pack nouns.
  ["paket manj kot 2 €", 200],
  ["steklenica manj kot 3 €", 300],
  ["porcija manj kot 5 €", 500],
];

describe("S8 M3 N-2: an S8 lead without evidence of the shopper's own request sets no budget", () => {
  it.each(NOT_THE_SHOPPERS_REQUEST)("%s", (q) => {
    const f = interpretFollowUp(q, emptyState());
    expect(f.constraints.budgetCents, q).toBeUndefined();
    expect(f.kinds, q).not.toContain("budget");
  });
});

describe("S8 M3 N-2: the ledger reads no budget fact from the same inputs", () => {
  it.each(NOT_THE_SHOPPERS_REQUEST)("%s", (q, cents) => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText(q);
    expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === cents), q).toBe(false);
  });
});

// The deliberate Lead 3 gains stay budgets.
const SHOPPERS_REQUEST: [string, number][] = [
  ["manj kot 10 €", 1000],
  ["ne več kot 15 €", 1500],
  ["kvečjemu 20 €", 2000],
  ["5 € ali manj", 500],
  ["kosilo za manj kot 10 €", 1000],
  ["rabim kosilo manj kot 10 €", 1000],
  ["iščem vino za manj kot 8 €", 800],
  ["imam manj kot 10 €", 1000],
  ["naj bo skupaj manj kot 10 €", 1000],
  ["sestavi mi košarico za manj kot 20 €", 2000],
  ["predlagaj večerjo manj kot 15 €", 1500],
  ["kosilo za 4 osebe, manj kot 20 €", 2000],
  ["kosilo, ki stane manj kot 10 €", 1000],
  ["stalno kupujem mleko, manj kot 2 €", 200],
  ["prosim, manj kot 10 €", 1000],
  ["mleko 10 evrov ali manj", 1000],
];

describe("S8 M3 N-2: the shopper's own request with an S8 lead stays a budget", () => {
  it.each(SHOPPERS_REQUEST)("%s", (q, cents) => {
    expect(interpretFollowUp(q, emptyState()).constraints.budgetCents, q).toBe(cents);
    const l = new TurnLedger("2026-10-30");
    l.addUserText(q);
    expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === cents), q).toBe(true);
  });
});
