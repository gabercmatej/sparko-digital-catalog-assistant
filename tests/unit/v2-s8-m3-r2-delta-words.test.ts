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

// Re-review M3 R-2: with milk x2 in the list, a delta word ("več", "manj", "dodatno", "zraven", …) means the count is a
// change, not the new total; setting the line to it would lower or misstate it. No deterministic edit is made (as in
// production 76a3d43); the model handles the message.
describe("S8 M3 R-2: a count with a delta word is no set edit", () => {
  it.each([
    "naj bo eno mleko več",
    "naj bo 2 mleka več",
    "naj bo eno mleko vec",
    "naj bo dve mleki vec",
    "naj bo 1 več mleka",
    "naj bo eno več mleka",
    "mleka naj bo eno več",
    "mleka naj bo 2 več",
    "naj bo eno mleko manj",
    "naj bo 1 mleko dodatno",
    "naj bo 1 mleko zraven",
    "raje eno mleko več",
    "samo 1 mleko manj",
    "naj bodo 2 mleka več",
  ])("%s", (q) => {
    expect(interpretFollowUp(q, listState()).basket?.edit, q).toBeUndefined();
  });
});
