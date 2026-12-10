// E2E runner (S7): ONE production build for every suite; the date is the server-only SPARKO_TEST_NOW, set when
// `next start` is launched (playwright.config.ts passes E2E_TEST_NOW through). No date is inlined in the client
// bundle any more, so no suite can run against a "wrong-date build".
//
//   npm run test:e2e:release [-- <playwright args>]   release-*.spec.ts on 390/768/1440 at every clock in E2E_CLOCKS
//                                                     (default 2026-12-07, 2026-12-09, 2027-01-05) x every CHAT_V2_MODE
//                                                     in E2E_CHAT_V2_MODES (default internal, off, all; S9 A5-06)
//                                                     x every CHAT_V2_PIPELINE in E2E_PIPELINES (default legacy;
//                                                     `legacy,core` runs both answer pipelines).
//   npm run test:e2e:legacy                           ARCHIVED (S9 A5-04): the older specs no longer load against the
//                                                     current fixtures and live in tests/e2e-archive/legacy/, outside
//                                                     testDir. Their auth scenarios moved to release-auth.spec.ts.
//
// Ports: next on E2E_PORT (default 3200), the fake Upstash on E2E_UPSTASH_PORT (default E2E_PORT + 1).
// Set E2E_SKIP_BUILD=1 to reuse the existing .next build. Every run is logged with its clock, mode and exit code.
// S9 A5-06: every entry writes a Playwright JSON report (E2E_JSON_REPORT); its counts are printed and, on a full run (no
// extra Playwright args), the skip count is held to scripts/e2e/skip-baseline.json per CHAT_V2_MODE: more skips fail.
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { matrixExitCode, reportCounts, skipVerdict } from "./skips.mjs";

const suite = process.argv[2];
// `node run.mjs release -- --project=x` passes the "--" through (npm strips it): drop it, or Playwright ignores the filters.
const args = process.argv.slice(3).filter((a, i) => !(i === 0 && a === "--"));
if (suite !== "legacy" && suite !== "release") {
  console.error("usage: node scripts/e2e/run.mjs <legacy|release> [playwright args]");
  process.exit(2);
}
if (suite === "legacy") {
  console.error("[e2e] the legacy suite is archived (S9 A5-04): tests/e2e-archive/legacy/. To revive a spec, move it back");
  console.error("[e2e] into tests/e2e/ and fix it against the current fixtures. The release gate is `npm run test:e2e:release`.");
  process.exit(2);
}

const list = (v, dflt) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : dflt);
const CLOCKS = list(process.env.E2E_CLOCKS, ["2026-12-07", "2026-12-09", "2027-01-05"]);
const MODES = list(process.env.E2E_CHAT_V2_MODES ?? process.env.E2E_CHAT_V2_MODE, ["internal", "off", "all"]);
const PIPELINES = list(process.env.E2E_PIPELINES, ["legacy"]).map((p) => (p.toLowerCase() === "core" ? "core" : "legacy"));
const LEGACY_CLOCK = process.env.E2E_LEGACY_CLOCK ?? "2026-10-28";
const PORT = process.env.E2E_PORT ?? "3200";
const UPSTASH_PORT = process.env.E2E_UPSTASH_PORT ?? String(Number(PORT) + 1);
const BASELINE = JSON.parse(fs.readFileSync(new URL("./skip-baseline.json", import.meta.url), "utf8"));

/** True when something already listens on the port (a leftover server from an earlier or concurrent run). */
function listening(port) {
  return new Promise((resolve) => {
    const sock = createConnection({ port: Number(port), host: "127.0.0.1" });
    sock.once("connect", () => (sock.destroy(), resolve(true)));
    sock.once("error", () => resolve(false));
  });
}

function run(cmd, env) {
  console.log(`\n[e2e] $ ${cmd}`);
  const r = spawnSync(cmd, { stdio: "inherit", shell: true, env });
  return r.status ?? 1;
}

// Never let a key or a paid-API switch reach the test server (the chat route must use its deterministic fallback).
const base = { ...process.env, ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "", E2E_PORT: PORT };
delete base.NEXT_PUBLIC_SPARKO_DEMO_DATE; // removed in S7; a stale shell value must not leak into the build

if (!process.env.E2E_SKIP_BUILD && run("npm run build", base) !== 0) process.exit(1);

const quoted = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
const results = [];
const matrix =
  suite === "release"
    ? CLOCKS.flatMap((clock) => MODES.flatMap((mode) => PIPELINES.map((pipeline) => ({ clock, mode, pipeline }))))
    : PIPELINES.map((pipeline) => ({ clock: LEGACY_CLOCK, mode: "internal", pipeline }));
for (const { clock, mode, pipeline } of matrix) {
  console.log(`\n[e2e] ${suite} suites, SPARKO_TEST_NOW=${clock}, CHAT_V2_MODE=${mode}, CHAT_V2_PIPELINE=${pipeline}`);
  // Every entry starts its own next + fake store. A server left on either port (an earlier run, another session) would
  // be shared, and its accounts or its clock would leak into this entry: refuse instead of producing a false result.
  const busy = [];
  for (const p of [PORT, UPSTASH_PORT]) if (await listening(p)) busy.push(p);
  if (busy.length) {
    console.error(`[e2e] port(s) ${busy.join(", ")} already in use: stop the leftover server(s) and re-run`);
    results.push({ clock, mode, pipeline, code: 1 });
    continue;
  }
  // A fresh random fake-store token per entry: an ad-hoc run elsewhere that reuses the port cannot touch this store.
  const E2E_UPSTASH_TOKEN = randomBytes(16).toString("hex");
  const E2E_JSON_REPORT = path.join(os.tmpdir(), `sparko-e2e-${process.pid}-${results.length}.json`);
  fs.rmSync(E2E_JSON_REPORT, { force: true });
  const code = run(`npx playwright test ${quoted}`.trim(), { ...base, E2E_SUITE: suite, E2E_TEST_NOW: clock, E2E_CHAT_V2_MODE: mode, E2E_CHAT_V2_PIPELINE: pipeline, E2E_UPSTASH_TOKEN, E2E_JSON_REPORT });
  let counts = null;
  try { counts = reportCounts(JSON.parse(fs.readFileSync(E2E_JSON_REPORT, "utf8"))); } catch {}
  fs.rmSync(E2E_JSON_REPORT, { force: true });
  results.push({ clock, mode, pipeline, code, counts, skips: skipVerdict(counts, mode, BASELINE) });
}
// The baseline describes the full release run; ad-hoc runs (extra Playwright args, e.g. one project) only report.
const enforceSkips = suite === "release" && !quoted;
console.log("\n[e2e] summary");
let skippedTotal = 0;
for (const r of results) {
  skippedTotal += r.counts?.skipped ?? 0;
  const c = r.counts ? `passed=${r.counts.passed} failed=${r.counts.failed} flaky=${r.counts.flaky} skipped=${r.counts.skipped}` : "counts=unknown";
  console.log(`[e2e] ${suite} clock=${r.clock} mode=${r.mode} pipeline=${r.pipeline} exit=${r.code} ${c} skips=${r.skips.ok ? "ok" : enforceSkips ? "FAIL" : "not-enforced"} (${r.skips.reason})`);
}
console.log(`[e2e] skipped total: ${skippedTotal}${enforceSkips ? "" : " (baseline not enforced: ad-hoc run with Playwright args)"}`);
process.exit(matrixExitCode(results, { enforceSkips }));
