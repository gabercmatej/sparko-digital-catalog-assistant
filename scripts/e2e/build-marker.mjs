// Records which date a production build was made for, in .next/sparko-build.json, right after `next build`.
// NEXT_PUBLIC_SPARKO_DEMO_DATE is inlined at build time, so the E2E config reads this marker to refuse running a suite
// against the wrong build (legacy suites need the fixture-date build, release suites need the real-date build).
// The env is resolved the same way `next build` resolves it (process env + .env files).
// Never fails the build (it also runs in the Vercel build): on any problem it only warns, and E2E then refuses to run.
import fs from "node:fs";
import path from "node:path";

try {
  const dir = process.cwd();
  // Loaded inside the try: @next/env is a transitive dependency (of next), so a missing module only warns.
  const { default: nextEnv } = await import("@next/env");
  nextEnv.loadEnvConfig(dir, false, { info: () => {}, error: () => {} });
  const raw = process.env.NEXT_PUBLIC_SPARKO_DEMO_DATE ?? "";
  const demoDate = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
  const out = path.join(dir, ".next", "sparko-build.json");
  fs.writeFileSync(out, JSON.stringify({ kind: demoDate ? "fixture" : "real", demoDate, builtAt: new Date().toISOString() }, null, 2) + "\n");
  console.log(`build-marker: ${demoDate ? `FIXTURE-DATE build (${demoDate}): test-only, never deploy` : "real-date build"}`);
} catch (err) {
  console.warn(`build-marker: not written (${err instanceof Error ? err.message : "unknown"})`);
}
