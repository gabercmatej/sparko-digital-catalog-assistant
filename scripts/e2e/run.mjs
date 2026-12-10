// E2E runner (S7): ONE production build for every suite; the date is the server-only SPARKO_TEST_NOW, set when
// `next start` is launched (playwright.config.ts passes E2E_TEST_NOW through). No date is inlined in the client
// bundle any more, so no suite can run against a "wrong-date build".
//
//   npm run test:e2e:release [-- <playwright args>]   release-*.spec.ts on 390/768/1440 at every clock in E2E_CLOCKS
//                                                     (default 2026-12-07, 2026-12-09, 2027-01-05) x every CHAT_V2_MODE
//                                                     in E2E_CHAT_V2_MODES (default internal, all; `off` is allowed too)
//                                                     x every CHAT_V2_PIPELINE in E2E_PIPELINES (default legacy;
//                                                     `legacy,core` runs both answer pipelines).
//   npm run test:e2e:legacy                           ARCHIVED (S9 A5-04): the older specs no longer load against the
//                                                     current fixtures and live in tests/e2e-archive/legacy/, outside
//                                                     testDir. Their auth scenarios moved to release-auth.spec.ts.
//
// Ports: next on E2E_PORT (default 3200), the fake Upstash on E2E_UPSTASH_PORT (default E2E_PORT + 1).
// Set E2E_SKIP_BUILD=1 to reuse the existing .next build. Every run is logged with its clock, mode and exit code.
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";

const suite = process.argv[2];
const args = process.argv.slice(3);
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
const MODES = list(process.env.E2E_CHAT_V2_MODES ?? process.env.E2E_CHAT_V2_MODE, ["internal", "all"]);
const PIPELINES = list(process.env.E2E_PIPELINES, ["legacy"]).map((p) => (p.toLowerCase() === "core" ? "core" : "legacy"));
const LEGACY_CLOCK = process.env.E2E_LEGACY_CLOCK ?? "2026-10-28";
const PORT = process.env.E2E_PORT ?? "3200";
const UPSTASH_PORT = process.env.E2E_UPSTASH_PORT ?? String(Number(PORT) + 1);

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
  const code = run(`npx playwright test ${quoted}`.trim(), { ...base, E2E_SUITE: suite, E2E_TEST_NOW: clock, E2E_CHAT_V2_MODE: mode, E2E_CHAT_V2_PIPELINE: pipeline, E2E_UPSTASH_TOKEN });
  results.push({ clock, mode, pipeline, code });
}
console.log("\n[e2e] summary");
for (const r of results) console.log(`[e2e] ${suite} clock=${r.clock} mode=${r.mode} pipeline=${r.pipeline} exit=${r.code}`);
process.exit(results.some((r) => r.code !== 0) ? 1 : 0);
