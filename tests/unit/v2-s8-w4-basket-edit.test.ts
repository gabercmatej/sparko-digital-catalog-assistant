import { describe, expect, it } from "vitest";
import { emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";

const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
const EGGS = "jajca-izpod-kamniskih-planin-jata-emona-18-4426";
function listState() {
  const base = emptyState();
  return {
    ...base,
    referents: { ...base.referents, shown: [MILK, EGGS].map((productId, i) => ({ productId, offerId: `offer-${productId}`, ordinal: i + 1, turn: 1 })) },
    basket: { lines: [{ n: 1, productId: MILK, packs: 2, status: "to_buy" as const, item: "mleko" }, { n: 2, productId: EGGS, packs: 1, status: "to_buy" as const, item: "jajca" }] },
  };
}
// "naj bo 3" (singular) is the everyday form of "naj bodo 3"; it sets the line, it does not ignore the correction.
describe("S8 W4: quantity correction with 'naj bo'", () => {
  it.each([
    ["mleka naj bo 3", 1, 3],
    ["naj bo 3 mleka", 1, 3],
    ["jajc naj bo 2", 2, 2],
    ["mleka naj bodo 3", 1, 3],
  ])("%s", (q, n, packs) => {
    expect(interpretFollowUp(q, listState()).basket?.edit).toEqual({ kind: "set", n, packs });
  });
});
