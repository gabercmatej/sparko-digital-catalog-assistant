// S9 A5-03: one release gate. `npm run release:gate` runs, in order, and stops at the first failure:
//   typecheck -> lint -> vitest run -> build -> release:check --strict -> release E2E (mock inference, reuses the build)
// A skipped release-check item is not a pass: release:check runs with --strict, so SKIP (or FAIL) stops the gate.
// Every step runs with ANTHROPIC_API_KEY="" and SPARKO_PAID_API="" (no paid call can happen; an empty value also survives
// Next's .env loading). E2E ports: E2E_PORT (default 3250) and E2E_PORT + 1 for the fake store.
//
//   npm run release:gate            # full gate
//   node scripts/release/gate.mjs --list   # print the steps, run nothing
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** The gate steps, in order. `env` is merged over the blanked base env. */
export function gateSteps(env = process.env) {
  const port = env.E2E_PORT || "3250";
  return [
    { id: "typecheck", cmd: "npm run typecheck" },
    { id: "lint", cmd: "npm run lint" },
    { id: "unit", cmd: "npx vitest run" },
    { id: "build", cmd: "npm run build" },
    { id: "release-check", cmd: "node scripts/release/release-check.mjs --strict" },
    { id: "e2e-release", cmd: "node scripts/e2e/run.mjs release", env: { E2E_SKIP_BUILD: "1", E2E_PORT: port } },
  ];
}

/** Base env for every step: the paid API can never be reached. */
export function gateEnv(env = process.env) {
  return { ...env, ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" };
}

/** Default runner: a shell command with inherited stdio; returns the exit code (signal or spawn error -> 1). */
export function shellRunner(cmd, env) {
  const r = spawnSync(cmd, { stdio: "inherit", shell: true, env });
  return r.status ?? 1;
}

/**
 * Runs the steps in order and stops at the first non-zero exit. Returns { code, results } where results has one
 * entry per step: PASS, FAIL (exit code) or NOT RUN. code is 0 only when every step passed.
 */
export function runGate(steps, runner = shellRunner, { env = process.env, log = console.log } = {}) {
  const base = gateEnv(env);
  const results = [];
  let failed = false;
  for (const step of steps) {
    if (failed) { results.push({ id: step.id, status: "NOT RUN" }); continue; }
    log(`\n[gate] ${step.id}: $ ${step.cmd}`);
    const started = Date.now();
    const exit = runner(step.cmd, { ...base, ...(step.env ?? {}), ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" });
    const secs = Math.round((Date.now() - started) / 1000);
    if (exit === 0) results.push({ id: step.id, status: "PASS", secs });
    else { results.push({ id: step.id, status: "FAIL", exit, secs }); failed = true; }
  }
  log("\n[gate] summary");
  for (const r of results) log(`[gate] ${r.status.padEnd(7)} ${r.id}${r.exit !== undefined ? ` (exit ${r.exit})` : ""}${r.secs !== undefined ? ` ${r.secs}s` : ""}`);
  const code = failed ? 1 : 0;
  log(`RELEASE-GATE ${code ? "FAIL" : "PASS"} (${results.filter((r) => r.status === "PASS").length}/${steps.length} steps passed)`);
  return { code, results };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const steps = gateSteps();
  if (process.argv.includes("--list")) {
    for (const s of steps) console.log(`${s.id}: ${s.cmd}${s.env ? ` (${Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join(" ")})` : ""}`);
    process.exit(0);
  }
  process.exit(runGate(steps).code);
}
