/**
 * "Kaj je cenejše, sveže ali trajno mleko?" compares the two milks it names. With trajno mleko already shown, it was read
 * as "cheaper than trajno mleko": its 0,99 € became a ceiling, the validator rejected sveže mleko's 1,19 € ("izdelek ni
 * cenejši") and the cards were dropped (dev run 22b3051, e-mleko-compare 7 of 10 runs).
 */
import { describe, expect, it } from "vitest";
import { eitherOrComparison, emptyState, interpretFollowUp, PAGE_SIZE, recordShown, rememberQuery } from "@/lib/assistant/v2/state";

const TRAJNO = "trajno-pomursko-mleko-3-5-1l-4426";
const SVEZE = "sveze-mleko-spar-3-5-pet-1l-4426";
const SKUTA = "prekmurska-domaca-skuta-1kg-4426";
const ref = (pid: string) => ({ productId: pid, offerId: `offer-${pid}` });

describe("either/or cheaper question", () => {
  it("recognises two named sides", () => {
    expect(eitherOrComparison("Kaj je cenejše, sveže ali trajno mleko?")).toBe(true);
    expect(eitherOrComparison("sveze al trajno mleko, kaj je ceneje")).toBe(true);
    expect(eitherOrComparison("Je bolj poceni sveže ali trajno mleko?")).toBe(true);
    expect(eitherOrComparison("Imaš kaj cenejšega ali podobnega?")).toBe(false);
    expect(eitherOrComparison("Ali bo kaj cenejšega od skute?")).toBe(false);
    expect(eitherOrComparison("Enako, ampak ceneje")).toBe(false);
  });

  it("sets no ceiling from the shown focus", () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(TRAJNO), ref(SVEZE)], 1), "mleko", PAGE_SIZE);
    for (const q of ["Kaj je cenejše, sveže ali trajno mleko?", "Je bolj poceni sveže ali trajno mleko?", "sveze al trajno mleko, kaj je ceneje"]) {
      const fu = interpretFollowUp(q, s);
      expect(fu.cheaper).toBeUndefined();
      expect(fu.cheaperThan).toBeUndefined();
      expect(fu.kinds).not.toContain("cheaper");
      expect(fu.hints.join(" ")).toMatch(/kateri je cenejši/);
    }
    // Fresh conversation: no "cheaper than what you named" hint either.
    expect(interpretFollowUp("Kaj je cenejše, sveže ali trajno mleko?", emptyState()).hints.join(" ")).not.toMatch(/cenejšo/);
  });

  it("keeps real cheaper follow-ups", () => {
    const s = rememberQuery(recordShown(emptyState(), [ref(SKUTA)], 1), "skuta", PAGE_SIZE);
    expect(interpretFollowUp("Ali bo kaj cenejšega od skute?", s).cheaper?.anchor.productId).toBe(SKUTA);
    expect(interpretFollowUp("Imaš kaj cenejšega ali podobnega?", s).cheaper?.anchor.productId).toBe(SKUTA);
  });
});
