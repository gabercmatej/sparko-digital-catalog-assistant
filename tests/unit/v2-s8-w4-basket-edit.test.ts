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

// Review S8 W1 L3: on a multi-piece pack (18 eggs) a count followed by the item noun counts pieces, not packs, so no
// deterministic edit is made ("naj bo 10 jajc" must not become 10 packs of 18). Pack words and bare counts still set.
describe("S8 review L3: a piece count on a multi-piece pack is not a pack edit", () => {
  it.each(["naj bo 10 jajc", "jajc naj bo 10 jajc", "raje 6 jajc", "samo 12 jajc", "naj bo deset jajc", "naj bodo 10 kosov jajc", "ne 18, ampak 10 jajc"])(
    "%s",
    (q) => {
      const edit = interpretFollowUp(q, listState()).basket?.edit;
      expect(edit, q).toBeUndefined();
    },
  );

  it.each([
    ["jajc naj bo 2", 2, 2],
    ["jajca naj bodo 2 paketa", 2, 2],
    ["jajc raje 3 škatle", 2, 3],
    ["jajca: samo 1 karton", 2, 1],
    ["naj bo 3 mleka", 1, 3],
  ])("%s still sets the pack count", (q, n, packs) => {
    expect(interpretFollowUp(q, listState()).basket?.edit).toEqual({ kind: "set", n, packs });
  });
});

describe("S8 delta review L3: a large bare count after the noun is not a pack edit on a multi-piece pack", () => {
  it.each(["jajc naj bo 10", "jajc naj bo 20", "jajca naj bodo 12", "jajc naj bo deset", "jajc raje 6", "jajc naj bo 10 prosim"])("%s", (q) => {
    expect(interpretFollowUp(q, listState()).basket?.edit, q).toBeUndefined();
  });

  it.each([
    ["jajc naj bo 4", 2, 4],
    ["jajc naj bo 1 prosim", 2, 1],
    ["jajca naj bodo 10 paketov", 2, 10],
    ["mleka naj bo 10", 1, 10],
  ])("%s still sets the pack count", (q, n, packs) => {
    expect(interpretFollowUp(q, listState()).basket?.edit).toEqual({ kind: "set", n, packs });
  });
});
