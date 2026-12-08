import { describe, expect, it } from "vitest";
import { matchBand, statusOrdered } from "@/lib/assistant/v2/tools/searchProducts";
import type { SearchHit } from "@/lib/search/ranker";

// Integration contract (sprint7/int, 2026-12-08): inside one match band offer status orders first, then confidence.
// The ranker already lists confident rows first ("pica": the pizza before the tray); the tool's status reorder never
// leaves an expired row above a current row of the same band (search-probe "expired above current" = 0).
const hit = (confident: boolean): SearchHit =>
  ({ confident, variantMatch: "none", matched: ["pica"], fuzzy: [], directWords: 1 }) as unknown as SearchHit;
type Row = { name: string; view: { status: "current" | "upcoming" | "expired" }; hit: SearchHit };

describe("statusOrdered: status first, then confidence", () => {
  it("confidence is not part of the match band", () => {
    expect(matchBand(hit(true))).toBe(matchBand(hit(false)));
  });

  it("a current row of the band ranks above an expired confident one", () => {
    const rows: Row[] = [
      { name: "Pizza vegetariana", view: { status: "expired" }, hit: hit(true) },
      { name: "Pekač za pico", view: { status: "current" }, hit: hit(false) },
    ];
    expect(statusOrdered(rows).map((r) => r.name)).toEqual(["Pekač za pico", "Pizza vegetariana"]);
  });

  it("among rows of one status, confident rows lead under relevance order", () => {
    const rows: Row[] = [
      { name: "Pekač", view: { status: "current" }, hit: hit(false) },
      { name: "Pizza A", view: { status: "expired" }, hit: hit(true) },
      { name: "Pizza B", view: { status: "current" }, hit: hit(true) },
    ];
    expect(statusOrdered(rows).map((r) => r.name)).toEqual(["Pizza B", "Pekač", "Pizza A"]);
    // An explicit price sort keeps its order among rows of one status.
    expect(statusOrdered(rows, false).map((r) => r.name)).toEqual(["Pekač", "Pizza B", "Pizza A"]);
  });
});
