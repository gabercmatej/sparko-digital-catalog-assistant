import { describe, expect, it } from "vitest";
import { resolveDirective } from "@/lib/assistant/v2/blocks";
import { TurnLedger } from "@/lib/assistant/v2/ledger";

// »Pokaži kave v akciji.« → »Drugo vprašanje: kaj je v akciji za mačke?«: a card of the earlier topic (the coffee, a
// <kontekst> id) may not ride along with this turn's cat food unless the answer names it.

const COFFEE = "nescafe-classic-instant-kava-200g-4426";
const CAT = "whiskas-macja-mokra-hrana-4x85g-4426";
const offerOf = (pid: string) => `offer-${pid}`;

function ledgerWith(fresh: string[]): TurnLedger {
  const ledger = new TurnLedger("2026-10-30");
  ledger.addResult({ facts: [], productIds: [COFFEE], offerIds: [] }, { context: true });
  ledger.addKnownOffer(COFFEE, offerOf(COFFEE));
  if (fresh.length) ledger.addResult({ facts: [], productIds: fresh, offerIds: fresh.map(offerOf) });
  return ledger;
}

describe("cards of an earlier topic", () => {
  it("drops an unnamed earlier-turn product when this turn's search found others", () => {
    const ledger = ledgerWith([CAT]);
    const before = "Za mačke je v akciji Whiskas mokra hrana.";
    expect(resolveDirective(`products:${offerOf(COFFEE)}`, ledger, before)).toEqual({ kind: "dropped", reason: "earlier topic" });
    const mixed = resolveDirective(`products:${CAT},${COFFEE}`, ledger, before);
    expect(mixed.kind === "block" && mixed.shown.map((s) => s.productId)).toEqual([CAT]);
  });

  it("keeps it when the answer names it", () => {
    const d = resolveDirective(`products:${COFFEE}`, ledgerWith([CAT]), "Nescafe Classic, ki si ga gledal prej, je še vedno v akciji.");
    expect(d.kind).toBe("block");
  });

  it("keeps it on a follow-up without a fresh search (»Katero se najbolj splača?«)", () => {
    expect(resolveDirective(`products:${COFFEE}`, ledgerWith([]), "").kind).toBe("block");
  });

  it("keeps it when this turn's search found it again", () => {
    expect(resolveDirective(`products:${COFFEE}`, ledgerWith([COFFEE, CAT]), "").kind).toBe("block");
  });
});
