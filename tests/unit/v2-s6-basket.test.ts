import { describe, expect, it } from "vitest";
import type { SessionState } from "@/lib/assistant/v2/contracts";
import { applyFollowUp, emptyState, interpretFollowUp, mergeBasket, renderStateForPrompt } from "@/lib/assistant/v2/state";
import { withSessionBudget } from "@/lib/assistant/v2/tools/priceBasket";
import type { ToolDefinition } from "@/lib/assistant/v2/contracts";

const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
const EGGS = "jajca-izpod-kamniskih-planin-jata-emona-18-4426";

function listState(extra: Partial<NonNullable<SessionState["basket"]>> = {}): SessionState {
  const base = emptyState();
  return {
    ...base,
    constraints: { budgetCents: 1000 },
    referents: {
      ...base.referents,
      shown: [MILK, EGGS].map((productId, i) => ({ productId, offerId: `offer-${productId}`, ordinal: i + 1, turn: 1 })),
    },
    basket: {
      lines: [
        { n: 1, productId: MILK, packs: 2, status: "to_buy", item: "mleko" },
        { n: 2, productId: EGGS, packs: 1, status: "to_buy", item: "jajca" },
      ],
      ...extra,
    },
  };
}

const step = (q: string, s: SessionState) => applyFollowUp(s, interpretFollowUp(q, s));

describe("S6 basket: quantity correction SETs the pack count", () => {
  it.each(["ne 2, ampak 3 mleka", "raje 3 mleka", "naj bodo 3 mleka"])("%j -> milk = 3 packs", (q) => {
    const fu = interpretFollowUp(q, listState());
    expect(fu.basket?.edit).toEqual({ kind: "set", n: 1, packs: 3 });
    const next = step(q, listState());
    expect(next.basket?.lines.find((l) => l.n === 1)?.packs).toBe(3);
    expect(next.basket?.lines.find((l) => l.n === 2)?.packs).toBe(1);
  });
  it("'samo 1 mleko' sets 1 (not adds)", () => {
    expect(step("samo 1 mleko", listState()).basket?.lines.find((l) => l.n === 1)?.packs).toBe(1);
  });
});

describe("S6 basket: removal", () => {
  it("'odstrani mleko' marks the line removed, not an exclude term", () => {
    const fu = interpretFollowUp("odstrani mleko", listState());
    expect(fu.basket?.edit).toEqual({ kind: "remove", n: 1 });
    expect(fu.constraints.excludeTerms).toBeUndefined();
    const next = step("odstrani mleko", listState());
    expect(next.basket?.lines.find((l) => l.n === 1)?.status).toBe("removed");
  });
  it("'iz mojega kataloga' keeps the saved-products behaviour", () => {
    expect(interpretFollowUp("odstrani mleko iz mojega kataloga", listState()).basket?.edit).toBeUndefined();
  });
  it("without a basket there is no basket edit", () => {
    expect(interpretFollowUp("odstrani mleko", emptyState()).basket?.edit).toBeUndefined();
  });
});

describe("S6 basket: budget and total carried across turns", () => {
  it("mergeBasket keeps item/productId/status, stores total and budget", () => {
    const prev = listState().basket!;
    prev.lines[1] = { ...prev.lines[1], status: "removed" };
    const merged = mergeBasket(prev, [{ productId: MILK, packs: 3 }], 357, 1000);
    expect(merged.lines.find((l) => l.productId === MILK)).toMatchObject({ n: 1, packs: 3, status: "to_buy", item: "mleko" });
    expect(merged.lines.find((l) => l.productId === EGGS)?.status).toBe("removed");
    expect(merged.totalCents).toBe(357);
    expect(merged.budgetCents).toBe(1000);
  });
  it("a basket follow-up restores the basket budget when the topic constraints lost it", () => {
    const s = listState({ budgetCents: 800 });
    s.constraints = {};
    const next = step("raje 3 mleka", s);
    expect(next.constraints.budgetCents ?? next.basket?.budgetCents).toBe(800);
  });
  it("an edit invalidates the stored total; the prompt shows remainder and over-budget", () => {
    expect(step("raje 3 mleka", listState({ totalCents: 500 })).basket?.totalCents).toBeUndefined();
    expect(renderStateForPrompt(listState({ totalCents: 600, budgetCents: 1000 }))).toMatch(/ostane 4,00 €/);
    expect(renderStateForPrompt(listState({ totalCents: 1200, budgetCents: 1000 }))).toMatch(/2,00 € nad proračunom/);
  });
  it("withSessionBudget injects the session budget only when the call has none", async () => {
    const seen: unknown[] = [];
    const tool = { name: "price_basket", run: async (v: unknown) => (seen.push(v), { ok: true }) } as unknown as ToolDefinition;
    const w = withSessionBudget(tool, () => 900);
    await w.run({ lines: [] }, {} as never);
    await w.run({ lines: [], budget_cents: 500 }, {} as never);
    expect(seen).toEqual([{ lines: [], budget_cents: 900 }, { lines: [], budget_cents: 500 }]);
  });
});
