import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

// Review M3 A-H2: "manj kot / ne več kot / kvečjemu / N € ali manj" is a session budget only in a shopping request.
// A statement or question about a difference, a saving, a discount, a coupon, a price reduction, "is this less than"
// or a spending period sets none (as in production, which had none of these leads). Each row is a reviewer input.
const REVIEW_NOT_BUDGET: [string, number][] = [
  ["razlika je manj kot 1 €", 100],
  ["ali je mleko manj kot 1 €?", 100],
  ["je to manj kot 5 €?", 500],
  ["prihranim manj kot 2 €", 200],
  ["popust je manj kot 1 €", 100],
  ["kateri sir je cenejši za manj kot 1 €", 100],
  ["zakaj je ta jogurt manj kot 1 € cenejši", 100],
  ["to je 2 € ali manj ceneje", 200],
  ["ali se splača, če je razlika kvečjemu 1 €", 100],
  ["pokaži izdelke, ki so znižani za manj kot 1 €", 100],
  ["znižano za ne več kot 2 €", 200],
  ["kvečjemu 2 € prihranka", 200],
  ["pivo manj kot 2 € za pločevinko", 200],
  ["kupon velja za nakup manj kot 30 €", 3000],
  ["pri nakupu nad 30 € manj kot 5 € popusta", 500],
  ["koliko prihranim, če kupim za manj kot 20 €", 2000],
  ["manj kot 50 € mesečno", 5000],
  ["tedensko manj kot 50 €", 5000],
];

describe("S8 M3 A-H2: comparison statements and questions set no session budget", () => {
  it.each(REVIEW_NOT_BUDGET)("%s", (q) => {
    const f = interpretFollowUp(q, emptyState());
    expect(f.constraints.budgetCents, q).toBeUndefined();
    expect(f.kinds, q).not.toContain("budget");
  });
});

describe("S8 M3 A-H2: the ledger reads no budget fact from the same inputs", () => {
  it.each(REVIEW_NOT_BUDGET)("%s", (q, cents) => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText(q);
    expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === cents), q).toBe(false);
  });
});

describe("S8 M3 A-H2: shopping requests with the S8 leads stay a budget", () => {
  it.each([
    ["imam samo 10 €", 1000],
    ["ne več kot 15 €", 1500],
    ["največ 20 €", 2000],
    ["5 € ali manj", 500],
    ["pokaži sir manj kot 5 €", 500],
    ["kosilo za 4 osebe, manj kot 20 €", 2000],
    ["naj bo manj kot 10 €", 1000],
    ["proračun je manj kot 20 €", 2000],
    ["kosilo, ki stane manj kot 10 €", 1000],
  ] as const)("%s", (q, cents) => {
    expect(interpretFollowUp(q, emptyState()).constraints.budgetCents, q).toBe(cents);
  });
});
