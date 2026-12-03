import { describe, expect, it } from "vitest";
import { selectCases, stratifiedSample } from "../../evals/run";

const mk = (id: string, ...tags: string[]) => ({ id, tags });
const pool = [
  ...Array.from({ length: 20 }, (_, i) => mk(`search-${i}`, "search")),
  ...Array.from({ length: 10 }, (_, i) => mk(`archive-${i}`, "archive", "expired")),
  ...Array.from({ length: 6 }, (_, i) => mk(`adv-${i}`, "adversarial", "injection")),
  mk("loc-0", "location"),
];

describe("stratifiedSample", () => {
  it("returns exactly n cases, every stratum represented, deterministic", () => {
    const a = stratifiedSample(pool, 12);
    const b = stratifiedSample([...pool].reverse(), 12);
    expect(a).toHaveLength(12);
    expect(new Set(a.map((c) => c.tags[0]))).toEqual(new Set(["search", "archive", "adversarial", "location"]));
    expect(a.map((c) => c.id).sort()).toEqual(b.map((c) => c.id).sort());
  });
  it("is proportional (largest stratum gets most)", () => {
    const s = stratifiedSample(pool, 18);
    const n = (t: string) => s.filter((c) => c.tags[0] === t).length;
    expect(n("search")).toBeGreaterThan(n("archive"));
    expect(n("archive")).toBeGreaterThanOrEqual(n("adversarial"));
  });
  it("returns all cases when n >= size or n = 0", () => {
    expect(stratifiedSample(pool, 0)).toHaveLength(pool.length);
    expect(stratifiedSample(pool, 999)).toHaveLength(pool.length);
  });
});

describe("selectCases", () => {
  it("filters by any tag before sampling", () => {
    const s = selectCases(pool, { tags: ["expired", "injection"] });
    expect(s).toHaveLength(16);
    expect(selectCases(pool, { tags: ["injection"], sample: 3 })).toHaveLength(3);
  });
  it("--case wins over everything", () => {
    expect(selectCases(pool, { only: ["loc-0"], tags: ["search"] })).toHaveLength(0);
    expect(selectCases(pool, { only: ["loc-0"] }).map((c) => c.id)).toEqual(["loc-0"]);
  });
});
