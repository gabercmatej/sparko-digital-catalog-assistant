import { describe, expect, it } from "vitest";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";
import { contentWords } from "@/lib/assistant/v2/words";

// Sprint 8 W4: budget limits phrased as "ne več kot", "manj kot", "N € ali manj" were not read as a budget, so the
// model got no budgetCents constraint and the over-budget handling never ran.
describe("budget phrases", () => {
  const cases: [string, number][] = [
    ["mleko ne več kot 10 €", 1000],
    ["mleko manj kot 10 €", 1000],
    ["mleko 10 € ali manj", 1000],
    ["mleko 10 evrov ali manj", 1000],
    ["mleko do 10 €", 1000],
    ["mleko največ 1,5 evra", 150],
    ["mleko kvečjemu 3 evre", 300],
  ];
  for (const [q, cents] of cases) {
    it(q, () => {
      const f = interpretFollowUp(q, emptyState());
      expect(f.constraints.budgetCents).toBe(cents);
      expect(f.kinds).toContain("budget");
      expect(contentWords(q)).toEqual(["mleko"]);
    });
  }
  it("a minimum is not a budget", () => {
    expect(interpretFollowUp("mleko več kot 10 €", emptyState()).constraints.budgetCents).toBeUndefined();
  });
});

import { TurnLedger } from "@/lib/assistant/v2/ledger";
describe("ledger reads the same budget phrases", () => {
  for (const q of ["mleko ne več kot 10 €", "mleko manj kot 10 €", "mleko 10 € ali manj", "mleko 10 evrov ali manj", "mleko kvečjemu 10 evrov"]) {
    it(q, () => {
      const l = new TurnLedger("2026-10-30");
      l.addUserText(q);
      expect(l.isTotal(1000)).toBe(true);
    });
  }
});
