// E2E runner that always builds the right build for the suite it runs, so no suite can run against the wrong build.
//
//   npm run test:e2e:release [-- <playwright args>]   real-date build (NEXT_PUBLIC_SPARKO_DEMO_DATE removed), then the
//                                                     release-*.spec.ts suites on 390/768/1440 in CHAT_V2_MODE
//                                                     internal, off and all (or only E2E_CHAT_V2_MODE when set).
//   npm run test:e2e:legacy  [-- <playwright args>]   FIXTURE-DATE build (NEXT_PUBLIC_SPARKO_DEMO_DATE=2026-10-28), then
//                                                     the older specs; afterwards the real-date build is restored.
//                                                     The fixture-date build is test-only and is never deployed.
//
// Extra args go to Playwright, e.g. `--project=mobile-390` or spec file filters. Set E2E_SKIP_BUILD=1 to reuse a build
// of the right kind (the Playwright config still checks .next/sparko-build.json and refuses a mismatch).
import { spawnSync } from "node:child_process";

const LEGACY_FIXTURE_DATE = "2026-10-28";
const suite = process.argv[2];
const args = process.argv.slice(3);
if (suite !== "legacy" && suite !== "release") {
  console.error("usage: node scripts/e2e/run.mjs <legacy|release> [playwright args]");
  process.exit(2);
}

function run(cmd, env) {
  console.log(`\n[e2e] $ ${cmd}`);
  const r = spawnSync(cmd, { stdio: "inherit", shell: true, env });
  return r.status ?? 1;
}

function build(kind) {
  const env = { ...process.env };
  delete env.NEXT_PUBLIC_SPARKO_DEMO_DATE;
  if (kind === "fixture") env.NEXT_PUBLIC_SPARKO_DEMO_DATE = LEGACY_FIXTURE_DATE;
  console.log(`[e2e] building the ${kind === "fixture" ? `FIXTURE-DATE (${LEGACY_FIXTURE_DATE}, test-only)` : "real-date"} build`);
  return run("npm run build", env);
}

const quoted = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
let exit = 0;

if (suite === "release") {
  if (!process.env.E2E_SKIP_BUILD && build("real") !== 0) process.exit(1);
  const modes = process.env.E2E_CHAT_V2_MODE ? [process.env.E2E_CHAT_V2_MODE] : ["internal", "off", "all"];
  for (const mode of modes) {
    console.log(`\n[e2e] release suites, CHAT_V2_MODE=${mode}`);
    const code = run(`npx playwright test ${quoted}`.trim(), { ...process.env, E2E_SUITE: "release", E2E_CHAT_V2_MODE: mode });
    console.log(`[e2e] release CHAT_V2_MODE=${mode} exit=${code}`);
    if (code !== 0) exit = code;
  }
} else {
  if (!process.env.E2E_SKIP_BUILD && build("fixture") !== 0) process.exit(1);
  exit = run(`npx playwright test ${quoted}`.trim(), { ...process.env, E2E_SUITE: "legacy" });
  console.log(`[e2e] legacy exit=${exit}`);
  if (!process.env.E2E_KEEP_FIXTURE_BUILD) {
    // Never leave a fixture-date build in .next.
    if (build("real") !== 0) exit = exit || 1;
  }
}
process.exit(exit);
