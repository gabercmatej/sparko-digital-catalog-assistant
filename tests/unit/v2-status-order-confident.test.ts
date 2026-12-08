import { describe, expect, it } from "vitest";
import { matchBand, statusOrdered } from "@/lib/assistant/v2/tools/searchProducts";
import type { SearchHit } from "@/lib/search/ranker";

// R3 request 2026-12-08: offer status only reorders equally good rows; a current related row ("Pekač za pico")
// must never move above an expired confident one ("Pizza vegetariana") for "pica".
const hit = (confident: boolean): SearchHit =>
  ({ confident, variantMatch: "none", matched: ["pica"], fuzzy: [], directWords: 1 }) as unknown as SearchHit;
type Row = { name: string; view: { status: "current" | "upcoming" | "expired" }; hit: SearchHit };

describe("statusOrdered: confident rows keep their lead", () => {
  it("an expired confident row stays above a current related row", () => {
    const rows: Row[] = [
      { name: "Pizza vegetariana", view: { status: "expired" }, hit: hit(true) },
      { name: "Pekač za pico", view: { status: "current" }, hit: hit(false) },
    ];
    expect(statusOrdered(rows).map((r) => r.name)).toEqual(["Pizza vegetariana", "Pekač za pico"]);
    expect(matchBand(rows[0].hit)).not.toBe(matchBand(rows[1].hit));
  });

  it("status still orders rows of equal confidence", () => {
    const rows: Row[] = [
      { name: "Pizza A", view: { status: "expired" }, hit: hit(true) },
      { name: "Pizza B", view: { status: "current" }, hit: hit(true) },
      { name: "Pekač", view: { status: "current" }, hit: hit(false) },
    ];
    expect(statusOrdered(rows).map((r) => r.name)).toEqual(["Pizza B", "Pizza A", "Pekač"]);
  });
});
