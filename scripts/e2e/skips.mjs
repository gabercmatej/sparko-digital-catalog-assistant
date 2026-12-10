// S9 A5-06: skipped release tests are counted, printed and held to a recorded baseline (scripts/e2e/skip-baseline.json).
// A skip is not a pass: a new skip (a test that silently stopped running on some engine or mode) fails the run until it
// is fixed or the baseline is deliberately raised in a reviewed commit. Pure functions, unit-tested in tests/unit/e2e-skips.test.ts.

/** Counts from a Playwright JSON report (`stats` block); null when the report is missing or unreadable. */
export function reportCounts(report) {
  const s = report && report.stats;
  if (!s || typeof s.skipped !== "number") return null;
  return { passed: s.expected ?? 0, failed: s.unexpected ?? 0, flaky: s.flaky ?? 0, skipped: s.skipped };
}

/**
 * Verdict for one matrix entry. `baseline` is `{ perMode: { internal: n, off: n, all: n } }`: the most skips an entry
 * in that CHAT_V2_MODE may have. Missing counts (no report) and a mode with no recorded baseline both fail.
 */
export function skipVerdict(counts, mode, baseline) {
  if (!counts) return { ok: false, reason: "no Playwright JSON report: skip count unknown" };
  const max = baseline?.perMode?.[mode];
  if (typeof max !== "number") return { ok: false, reason: `no skip baseline recorded for CHAT_V2_MODE=${mode}` };
  if (counts.skipped > max) return { ok: false, reason: `${counts.skipped} skipped > baseline ${max} for CHAT_V2_MODE=${mode}` };
  return { ok: true, reason: `${counts.skipped} skipped <= baseline ${max}` };
}

/** Exit code of the whole matrix: any Playwright failure or any skip-baseline breach fails. Ad-hoc runs (extra
 * Playwright args, e.g. one project) only report the skip count: the baseline describes the full release run. */
export function matrixExitCode(results, { enforceSkips = true } = {}) {
  if (results.some((r) => r.code !== 0)) return 1;
  if (enforceSkips && results.some((r) => !r.skips?.ok)) return 1;
  return 0;
}
