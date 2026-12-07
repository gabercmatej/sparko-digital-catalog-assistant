import { describe, expect, it } from "vitest";
import type { ToolResult } from "@/lib/assistant/v2/contracts";
import { buildFallback } from "@/lib/assistant/v2/fallback";

/**
 * The deterministic answer (core degraded mode) must not call a row "the product I found" when the search itself
 * says no row is a confident match. The legacy pipeline does not pass matchAware and keeps its frozen wording.
 */

type Row = { id: string; confident: boolean; price: number; card?: boolean };

function searchResult(quality: "full" | "partial" | "fuzzy", rows: Row[]): ToolResult<unknown> {
  return {
    ok: true,
    asOf: "2026-12-07",
    source: "search_products",
    facts: [],
    productIds: rows.map((r) => `p-${r.id}`),
    offerIds: rows.map((r) => `o-${r.id}`),
    data: {
      query: "cokolada z lesniki",
      match_quality: quality,
      unsatisfied_terms: quality === "full" ? [] : ["lesniki"],
      dropped_terms: [],
      results: rows.map((r) => ({
        product_id: `p-${r.id}`,
        name: `Izdelek ${r.id}`,
        match: { confident: r.confident, relation: r.confident ? "full" : "related" },
        offer: { offer_id: `o-${r.id}`, price_cents: r.price, conditions: { spar_plus_required: r.card === true } },
      })),
    },
  };
}

const base = { reason: "not_configured" as const, asOf: "2026-12-07" };
const offersOf = (a: ReturnType<typeof buildFallback>) => (a.blocks.find((b) => b.type === "products") as { offerIds: string[] } | undefined)?.offerIds;

describe("buildFallback, matchAware", () => {
  it("partial match: the rows are the closest hits, never the found product, and no price is stated", () => {
    const prefetch = searchResult("partial", [{ id: "a", confident: false, price: 199 }, { id: "b", confident: false, price: 299 }]);
    const a = buildFallback({ ...base, prefetch, matchAware: true });
    expect(a.text).toContain("nisem našel");
    expect(a.text).toContain("najbližji zadetki");
    expect(a.text).not.toContain("To sem našel");
    expect(a.text).not.toMatch(/\d+,\d\d €/);
    expect(offersOf(a)).toEqual(["o-a", "o-b"]);
  });

  it("fuzzy only: asks instead of presenting a guess", () => {
    const a = buildFallback({ ...base, prefetch: searchResult("fuzzy", [{ id: "a", confident: false, price: 199 }]), matchAware: true });
    expect(a.text).toContain("Si morda mislil");
    expect(a.text).not.toContain("To sem našel");
  });

  it("full match with related rows: the stated price is the confident row's, confident rows lead, the rest are named as related", () => {
    const prefetch = searchResult("full", [{ id: "rel", confident: false, price: 999 }, { id: "hit", confident: true, price: 149, card: true }, { id: "rel2", confident: false, price: 50 }]);
    const a = buildFallback({ ...base, prefetch, matchAware: true });
    expect(a.text).toContain("prvi zadetek stane 1,49 € s SPAR plus kartico");
    expect(a.text).toContain("sorodni");
    expect(offersOf(a)).toEqual(["o-hit", "o-rel", "o-rel2"]);
    expect(a.contextProductIds).toEqual(["p-hit", "p-rel", "p-rel2"]);
  });

  it("full match, every row confident: plain wording, order untouched", () => {
    const prefetch = searchResult("full", [{ id: "a", confident: true, price: 199 }, { id: "b", confident: true, price: 99 }]);
    const a = buildFallback({ ...base, prefetch, matchAware: true });
    expect(a.text).toBe("To sem našel v katalogih; prvi zadetek stane 1,99 €.");
    expect(offersOf(a)).toEqual(["o-a", "o-b"]);
  });

  it("archive mode keeps the past tense and never calls the rows current", () => {
    const a = buildFallback({ ...base, prefetch: searchResult("partial", [{ id: "a", confident: false, price: 199 }]), matchAware: true, archive: true });
    expect(a.text).toContain("v arhivskih katalogih nisem našel");
    expect(a.text).not.toContain("trenutnih");
  });

  it("without matchAware the wording is the frozen legacy one", () => {
    const prefetch = searchResult("partial", [{ id: "a", confident: false, price: 199 }, { id: "b", confident: false, price: 299 }]);
    const a = buildFallback({ ...base, prefetch });
    expect(a.text).toBe("To sem našel v katalogih; prvi zadetek stane 1,99 €.");
    expect(offersOf(a)).toEqual(["o-a", "o-b"]);
  });

  it("a result without match signals (another tool) is worded as before", () => {
    const r = searchResult("full", [{ id: "a", confident: true, price: 199 }]);
    delete (r as { data: Record<string, unknown> }).data.match_quality;
    const a = buildFallback({ ...base, prefetch: r, matchAware: true });
    expect(a.text).toBe("To sem našel v katalogih; prvi zadetek stane 1,99 €.");
  });
});
