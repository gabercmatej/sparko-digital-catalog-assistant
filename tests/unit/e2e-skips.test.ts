import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matrixExitCode, reportCounts, skipVerdict } from "../../scripts/e2e/skips.mjs";

// S9 A5-06: the release E2E runner prints skip counts and fails when an entry skips more than the recorded baseline.
const BASELINE = { perMode: { internal: 6, off: 10, all: 6 } };
const report = (skipped: number) => ({ stats: { expected: 100, unexpected: 0, flaky: 0, skipped } });

describe("S9 A5-06: E2E skip baseline gate", () => {
  it("reads counts from the Playwright JSON report", () => {
    expect(reportCounts(report(3))).toEqual({ passed: 100, failed: 0, flaky: 0, skipped: 3 });
    expect(reportCounts(null)).toBeNull();
    expect(reportCounts({})).toBeNull();
  });

  it("at or below the baseline passes; above it fails", () => {
    expect(skipVerdict(reportCounts(report(6)), "internal", BASELINE).ok).toBe(true);
    expect(skipVerdict(reportCounts(report(5)), "internal", BASELINE).ok).toBe(true);
    const over = skipVerdict(reportCounts(report(7)), "internal", BASELINE);
    expect(over.ok).toBe(false);
    expect(over.reason).toMatch(/7 skipped > baseline 6/);
  });

  it("unknown counts or an unrecorded mode fail (a skip is never a pass)", () => {
    expect(skipVerdict(null, "internal", BASELINE).ok).toBe(false);
    expect(skipVerdict(reportCounts(report(0)), "beta", BASELINE).ok).toBe(false);
  });

  it("the matrix exits non-zero on a skip breach even when Playwright exited 0", () => {
    const ok = { code: 0, skips: { ok: true, reason: "" } };
    const breach = { code: 0, skips: { ok: false, reason: "7 skipped > baseline 6" } };
    expect(matrixExitCode([ok, ok])).toBe(0);
    expect(matrixExitCode([ok, breach])).toBe(1);
    expect(matrixExitCode([{ ...ok, code: 1 }])).toBe(1);
    // Ad-hoc runs (Playwright args) report but do not enforce; a Playwright failure still fails.
    expect(matrixExitCode([ok, breach], { enforceSkips: false })).toBe(0);
    expect(matrixExitCode([{ ...breach, code: 1 }], { enforceSkips: false })).toBe(1);
  });

  it("the recorded baseline covers every default mode and the runner defaults include off", () => {
    const recorded = JSON.parse(readFileSync("scripts/e2e/skip-baseline.json", "utf8"));
    for (const mode of ["internal", "off", "all"]) expect(typeof recorded.perMode[mode]).toBe("number");
    const runner = readFileSync("scripts/e2e/run.mjs", "utf8");
    expect(runner).toMatch(/\["internal", "off", "all"\]/);
    expect(runner).toMatch(/matrixExitCode\(results, \{ enforceSkips \}\)/);
  });
});
