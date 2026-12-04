/**
 * dev a-sadje~embed: a meal word in a context sentence ("… za zajtrk") made the turn prefetch find_recipes, and the
 * recipe card showed yogurt and muesli for a question about discounted fruit. A meal is requested only when the asking
 * sentence names one, or the asking sentence is a bare deals question with nothing else to look up.
 */
import { describe, expect, it } from "vitest";
import { mealRequest } from "@/lib/assistant/v2/engine";

describe("mealRequest", () => {
  it("ignores a meal word in a context sentence when the question asks for something else", () => {
    expect(mealRequest("Pripravljam zajtrk. Kateri jogurti so znižani?")).toBe(false);
    expect(mealRequest("Za zajtrk jem sadje. Katero sadje je v akciji?")).toBe(false);
  });

  it("keeps real meal requests", () => {
    for (const q of [
      "Za kosilo bi rad nekaj s piščancem. Kaj priporočaš?",
      "Kaj naj skuham za večerjo?",
      "Imamo 4 osebe za kosilo. Kaj je v akciji?",
      "Kosilo za 4 osebe do 15 €",
    ]) expect(mealRequest(q), q).toBe(true);
  });

  it("no meal word, no meal", () => {
    expect(mealRequest("Katero sadje je v akciji?")).toBe(false);
  });
});
