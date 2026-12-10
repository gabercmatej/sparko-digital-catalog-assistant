import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

// Re-review M3 N-1: an older production lead ("do", "za N", "največ", "imam") followed by "ali manj" is read exactly as
// on production 76a3d43; only a match that itself starts with an S8 lead or is the bare "N € ali manj" form goes
// through the S8 guard. Expected values are production's (76a3d43) interpretFollowUp budget and ledger budget fact.
const PRODUCTION: [string, number][] = [
  ["kaj lahko skuham za 10 € ali manj?", 1000],
  ["imam 10 € ali manj, kaj lahko skuham?", 1000],
  ["kaj imate do 10 € ali manj?", 1000],
  ["kaj naj skuham za kosilo do 5 € ali manj?", 500],
  ["predlagaj večerjo za največ 8 € ali manj?", 800],
  ["kaj za večerjo za 4 za največ 12 € ali manj?", 1200],
  ["recept za kosilo do 10 € ali manj?", 1000],
  ["kosilo do 10 € ali manj, kaj predlagaš?", 1000],
  ["kaj lahko skuham za 10 eur ali manj?", 1000],
  ["imam samo 10 evrov ali manj", 1000],
  ["pod 5 € ali manj", 500],
];

describe("S8 M3 N-1: an older budget lead followed by \"ali manj\" keeps the production budget", () => {
  it.each(PRODUCTION)("%s", (q, cents) => {
    expect(interpretFollowUp(q, emptyState()).constraints.budgetCents, q).toBe(cents);
  });
});

describe("S8 M3 N-1: the ledger keeps the production budget fact for the same inputs", () => {
  it.each(PRODUCTION)("%s", (q, cents) => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText(q);
    expect(l.facts.filter((f) => f.kind === "total" && f.label === "budget").map((f) => f.cents), q).toEqual([cents]);
  });
});
