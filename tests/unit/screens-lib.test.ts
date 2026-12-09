import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM helper without types
import { buildReport, flatNameToKey, indexFiles, nestedPathToKey, parseArgs, reportMarkdown } from "../../scripts/qa/screens-lib.mjs";

describe("screens-lib", () => {
  it("parses flags, values and positionals", () => {
    expect(parseArgs(["compare", "a", "b", "--out", "d", "--threshold=0.01", "--verbose"])).toEqual({ _: ["compare", "a", "b"], out: "d", threshold: "0.01", verbose: true });
  });

  it("maps flat Lead-1 names to canonical keys with the explicit alias table", () => {
    expect(flatNameToKey("mobile-phone-390x844-domov.png")).toBe("390x844/home");
    expect(flatNameToKey("mobile-tablet-1180x820-moj-katalog-saved.png")).toBe("1180x820/moj-katalog-items");
    expect(flatNameToKey("mobile-phone-360x740-letak.png")).toBe("360x740/letak");
    expect(flatNameToKey("desktop-desk-1024x768-domov.png")).toBe("1024x768/home");
    expect(flatNameToKey("mobile-phone-390x844-chat.dom.txt")).toBeNull();
    expect(flatNameToKey("readme.png")).toBeNull();
  });

  it("normalizes nested paths and ignores everything else", () => {
    expect(nestedPathToKey("390x844/home.png")).toBe("390x844/home");
    expect(nestedPathToKey("390x844\\domov.png")).toBe("390x844/home");
    expect(nestedPathToKey("_selfcheck/390x844/home.png")).toBeNull();
    expect(nestedPathToKey("meta.json")).toBeNull();
    expect(indexFiles(["390x844/home.png", "mobile-phone-390x844-domov.png", "meta.json", "_selfcheck/390x844/home.png"])).toEqual({
      "390x844/home": "mobile-phone-390x844-domov.png",
    });
  });

  it("builds verdicts: pass under threshold, changed over, missing, size, extra", () => {
    const d = (w: number, h: number) => ({ w, h });
    const r = buildReport(
      [
        { key: "b/pass", baseline: d(10, 10), candidate: d(10, 10), changed: 0, total: 100 },
        { key: "a/low", baseline: d(10, 10), candidate: d(10, 10), changed: 1, total: 10000 },
        { key: "c/changed", baseline: d(10, 10), candidate: d(10, 10), changed: 50, total: 100 },
        { key: "d/missing", baseline: d(10, 10) },
        { key: "e/size", baseline: d(10, 10), candidate: d(10, 12) },
        { key: "f/extra", candidate: d(10, 10) },
      ],
      0.001,
    );
    expect(r.rows.map((x: { verdict: string }) => x.verdict)).toEqual(["PASS", "PASS", "CHANGED", "MISSING", "SIZE", "EXTRA"]);
    expect(r.summary).toMatchObject({ pass: 2, changed: 1, missing: 1, size: 1, extra: 1 });
    expect(r.ok).toBe(false);
    expect(buildReport([{ key: "x/y", baseline: d(1, 1), candidate: d(1, 1), changed: 0, total: 1 }, { key: "z/extra", candidate: d(1, 1) }]).ok).toBe(true);
    expect(reportMarkdown(r, "A", "B")).toContain("| c/changed | 10x10 | 50 | 0.500000 | CHANGED |");
  });
});
