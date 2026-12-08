import { describe, expect, it } from "vitest";
import { buildFallback } from "@/lib/assistant/v2/fallback";
import { contentWords, emptyState, interpretFollowUp, recordShown } from "@/lib/assistant/v2/state";
import { prefetchQuery } from "@/lib/search/query";

// Degraded mode (timeout / no model): the deterministic answer may never quote a chat or sale word ("pocem", "znižane",
// "drug", "dodaj drugo", "super") as a product the catalogs lack, and never drops the cards that were found for it.

const TUBORG = "tuborg-svetlo-pivo-6x05l-4426";
const PERSIL = "persil-pralni-prasek-4426";
const ref = (pid: string) => ({ productId: pid, offerId: `offer-${pid}` });
const base = { reason: "timeout" as const, asOf: "2026-10-30" };

function search(query: string, noMatch: string[], productIds: string[]) {
  return {
    ok: true,
    asOf: "2026-10-30",
    data: {
      query,
      results: productIds.map((id) => ({ product_id: id, name: id, offer: { offer_id: `offer-${id}`, price_cents: 899 } })),
      dropped_terms: noMatch.map((term) => ({ term, reason: "no_match" })),
    },
    facts: [],
    productIds,
    offerIds: productIds.map((id) => `offer-${id}`),
  } as never;
}

describe("fallback: filler and sale words are never the missing product", () => {
  for (const [query, word] of [
    ["tuborg pocem", "pocem"],
    ["tuborg znizane", "znizane"],
    ["tuborg akcija", "akcij"],
    ["dodaj drugo tuborg", "dodaj drugo"],
    ["drug tuborg", "drug"],
    ["super tuborg", "super"],
  ] as const) {
    it(`'${query}': shows the found cards and does not quote »${word}«`, () => {
      const fb = buildFallback({ ...base, prefetch: search(query, [word], [TUBORG]) });
      expect(fb.blocks).toEqual([{ type: "products", offerIds: [`offer-${TUBORG}`], layout: "card" }]);
      expect(fb.text).not.toContain(`»${word}«`);
      expect(fb.text).not.toMatch(/ni na voljo/);
    });
  }

  it("amount words are not the missing product: 'koka kola dva litra pa pol pocem' shows the cola", () => {
    const fb = buildFallback({ ...base, prefetch: search("koka kola dva litra pol pocem", ["dva litra pol pocem"], ["coca-cola-2l-4426"]) });
    expect(fb.text).not.toContain("»");
    expect(fb.blocks).toEqual([{ type: "products", offerIds: ["offer-coca-cola-2l-4426"], layout: "card" }]);
  });

  it("list framing is not the missing product: 'Delam seznam. Pokaži kave v akciji.'", () => {
    expect(prefetchQuery("Delam seznam. Pokaži kave v akciji.")).toBe("kave");
    const fb = buildFallback({ ...base, prefetch: search("Delam seznam kave", ["Delam seznam"], ["barcaffe-classic-mleta-kava-xxl-4426"]) });
    expect(fb.text).not.toContain("»");
    expect(fb.blocks.length).toBe(1);
  });

  it("a filler-only no-match with no results is not quoted either", () => {
    const fb = buildFallback({ ...base, prefetch: search("pocem", ["pocem"], []) });
    expect(fb.text).not.toContain("»pocem«");
    expect(fb.blocks).toEqual([]);
  });

  it("a real missing product word is still reported, without unrelated cards", () => {
    const fb = buildFallback({ ...base, prefetch: search("kokosovo mleko", ["kokosovo"], [TUBORG]) });
    expect(fb.text).toContain("»kokosovo«");
    expect(fb.text).toMatch(/ni v trenutnih katalogih, ki jih imam/);
    expect(fb.text).not.toMatch(/ni na voljo/);
    expect(fb.blocks).toEqual([]);
  });

  it("a minor missing word keeps the closest hits", () => {
    const fb = buildFallback({ ...base, prefetch: search("persil pralni prasek kapsule color", ["kapsule"], [PERSIL]) });
    expect(fb.text).toContain("»kapsule«");
    expect(fb.text).toMatch(/najbližje/);
    expect(fb.blocks).toEqual([{ type: "products", offerIds: [`offer-${PERSIL}`], layout: "card" }]);
  });
});

describe("colloquial save follow-ups", () => {
  const shownOne = recordShown(emptyState(), [ref(TUBORG)], 1);

  for (const text of ["dej ga v moj katalog", "Daj ga v Moj katalog.", "Super, to bom kupil. Shrani ga v Moj katalog."]) {
    it(`'${text}' saves the only shown product`, () => {
      const fu = interpretFollowUp(text, shownOne);
      expect(fu.action).toBe("save");
      expect(fu.focus?.productId).toBe(TUBORG);
      expect(fu.noNewQuery).toBe(true);
    });
  }

  it("'daj' without the catalog is not a save", () => {
    expect(interpretFollowUp("daj mi še eno pivo", shownOne).action).toBeUndefined();
  });

  it("chat words carry no product: 'Kaj pa drug detergent?' searches only the detergent", () => {
    expect(contentWords("Kaj pa drug detergent?")).toEqual(["detergent"]);
    expect(contentWords("Super, to bom kupil.")).toEqual([]);
  });
});
