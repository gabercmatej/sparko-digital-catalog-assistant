/**
 * A-03: the human publish audit covers 100 % of the new/changed offers by default; a sample only with an explicit `--n`.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SAMPLE, selectSample } from "../../scripts/ingest/lib/audit";

const rows = Array.from({ length: 250 }, (_, i) => ({ offerId: `o${i}`, catalogId: i % 2 ? "a" : "b", page: i % 17, flags: i % 50 === 0 ? ["flag"] : [] }));

describe("audit sample size (A-03)", () => {
  it("defaults to the whole population", () => {
    expect(DEFAULT_SAMPLE).toBe("all");
    // exportAudit's default n is the population size, which selects every row
    expect(selectSample(rows, rows.length, "0123456789abcdef")).toHaveLength(rows.length);
  });

  it("an explicit --n lowers it to a seeded sample of at least n plus every flagged offer", () => {
    const s = selectSample(rows, 60, "0123456789abcdef");
    expect(s.length).toBeGreaterThanOrEqual(60);
    expect(s.length).toBeLessThan(rows.length);
    for (const r of rows.filter((x) => x.flags.length)) expect(s).toContainEqual(r);
    expect(selectSample(rows, 60, "0123456789abcdef")).toEqual(s);
  });
});
