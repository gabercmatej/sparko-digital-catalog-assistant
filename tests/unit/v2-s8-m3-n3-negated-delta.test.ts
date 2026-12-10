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

// Re-review M3 N-3: a negated "ne več" / "nič več" / "ne manj" ("3, not more") restates the new total; it is no change
// word. These messages set the line exactly as production 76a3d43 does (values taken from 76a3d43).
describe("S8 M3 N-3: a negated delta word keeps the production set edit", () => {
  it.each([
    ["raje 3 mleka, ne več", 1, 3],
    ["samo 1 mleko, ne več", 1, 1],
    ["raje 3 mleka ne vec", 1, 3],
    ["samo eno mleko ne vec", 1, 1],
    ["ampak 1 mleko, ne več", 1, 1],
    ["raje 3 mleka in ne vec", 1, 3],
    ["ne vec, samo 1 mleko", 1, 1],
    ["samo 1 mleko, ne več in ne manj", 1, 1],
    ["raje 3 mleka, ne manj", 1, 3],
    ["naj bodo 2 mleka, ne več", 1, 2],
  ] as const)("%s", (q, n, packs) => {
    expect(interpretFollowUp(q, listState()).basket?.edit, q).toEqual({ kind: "set", n, packs });
  });

  // R-2 stays: a delta word that is not negated still makes the message no set edit.
  it.each([
    "raje eno mleko več, ne manj",
    "samo 1 mleko več, ne več",
    "raje eno mleko vec ne vec",
    "samo 1 mleko manj, ne več",
    "naj bo 1 mleko dodatno, ne več",
  ])("%s", (q) => {
    expect(interpretFollowUp(q, listState()).basket?.edit, q).toBeUndefined();
  });
});
