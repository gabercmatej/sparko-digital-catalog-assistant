import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

// Review S8 W1 M2: a budget persists and caps tool results, so the S8 budget leads ("ne več kot", "manj kot",
// "kvečjemu", "N € ali manj") must not set one for a minimum, a per-unit limit or a question about a past price.
const budgetOf = (q: string) => interpretFollowUp(q, emptyState()).constraints.budgetCents;

describe("S8 review M2: inputs that are not a budget set none", () => {
  const notBudget = [
    // a minimum
    "ne manj kot 5 €",
    "nič manj kot 5 €",
    "mleko, ampak ne manj kot 5 evrov",
    "Nič manj kot 5 eur",
    // a per-unit limit
    "manj kot 1 € na kos",
    "ne več kot 2 eur na osebo",
    "jogurt manj kot 1 € na kos",
    "meso ne več kot 10 €/kg",
    "olje manj kot 3 € na liter",
    "kvečjemu 2 € na porcijo",
    "2 € ali manj na kos",
    // a past price
    "prej je stalo manj kot 3 €?",
    "ali je mleko stalo manj kot 1 € prejšnji teden",
    "lani je bilo manj kot 2 €",
  ];
  for (const q of notBudget) {
    it(q, () => {
      const f = interpretFollowUp(q, emptyState());
      expect(f.constraints.budgetCents, q).toBeUndefined();
      expect(f.kinds, q).not.toContain("budget");
    });
  }

  it("the traps the S8 change already handled stay non-budget", () => {
    for (const q of ["ne več kot 2 mleka", "manj kot 3 jogurte", "kvečjemu 2", "ne več kot 5", "manj kot 20 % popusta", "manj kot 500 g", "mleko več kot 10 €"]) {
      expect(budgetOf(q), q).toBeUndefined();
    }
  });

  it("the S8 budget phrases still set the budget", () => {
    const cases: [string, number][] = [
      ["mleko ne več kot 10 €", 1000],
      ["mleko manj kot 10 €", 1000],
      ["mleko 10 € ali manj", 1000],
      ["mleko kvečjemu 3 evre", 300],
      ["nakup za vse skupaj manj kot 20 €", 2000],
      ["ne več kot 15 € za kosilo", 1500],
    ];
    for (const [q, cents] of cases) expect(budgetOf(q), q).toBe(cents);
  });

  it("the older leads keep their pre-S8 reading", () => {
    expect(budgetOf("mleko do 10 €")).toBe(1000);
    expect(budgetOf("največ 1,5 evra")).toBe(150);
    expect(budgetOf("imam samo 5 evrov")).toBe(500);
  });
});

describe("S8 review M2: the ledger reads no budget fact from the same inputs", () => {
  for (const [q, amount] of [
    ["ne manj kot 5 €", 500],
    ["nič manj kot 5 €", 500],
    ["manj kot 1 € na kos", 100],
    ["ne več kot 2 eur na osebo", 200],
    ["prej je stalo manj kot 3 €?", 300],
    ["ali je mleko stalo manj kot 1 € prejšnji teden", 100],
  ] as const) {
    it(q, () => {
      const l = new TurnLedger("2026-10-30");
      l.addUserText(q);
      expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === amount), q).toBe(false);
    });
  }
  it("a real S8 budget phrase is still a budget fact", () => {
    const l = new TurnLedger("2026-10-30");
    l.addUserText("mleko ne več kot 10 €");
    expect(l.facts.some((f) => f.kind === "total" && f.label === "budget" && f.cents === 1000)).toBe(true);
  });
});
