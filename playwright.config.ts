import { defineConfig, devices, type Project } from "@playwright/test";
import {
  AUTH_STATE_FILE,
  E2E_CHAT_V2_MODE,
  E2E_CHAT_V2_PIPELINE,
  E2E_PORT,
  E2E_SECRET,
  E2E_STORE_PREFIX,
  E2E_UPSTASH_PORT,
  E2E_UPSTASH_TOKEN,
  E2E_UPSTASH_URL,
  E2E_V2_INTERNAL_USER,
} from "./tests/e2e/auth-credentials";

const PORT = E2E_PORT;
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;

/**
 * One build, two suites (S7; see scripts/e2e/run.mjs). The date is never baked into the bundle: the server-only
 * SPARKO_TEST_NOW (from E2E_TEST_NOW) sets the server clock at `next start`, and the client takes "today" from the server.
 * - release: tests/e2e/release-*.spec.ts, run by `npm run test:e2e:release` at 2026-12-07, 2026-12-09 and 2027-01-05,
 *            in CHAT_V2_MODE internal, off and all, on Chromium 390/768/1440 and WebKit 390x664. release-auth.spec.ts
 *            (the access system) runs once per engine: mobile-390 and webkit-iphone.
 * - legacy:  the older specs, written against the fixture catalog week, run at E2E_TEST_NOW=2026-10-28.
 */
type Suite = "legacy" | "release";
const requested = process.env.E2E_SUITE;
if (requested && requested !== "legacy" && requested !== "release") throw new Error(`E2E_SUITE must be "legacy" or "release", got "${requested}"`);
const suite: Suite = (requested as Suite | undefined) ?? "release";
/** Server clock for this run (YYYY-MM-DD or ISO instant); empty = the real clock. */
const TEST_NOW = (process.env.E2E_TEST_NOW ?? (suite === "legacy" ? "2026-10-28" : "")).trim();
const RELEASE_SPECS = /release-.*\.spec\.ts$/;
/** S9 A5-04: the access-system flows (fresh contexts, own viewport) run once per engine, on the phone project. */
const RELEASE_ONCE = /release-auth\.spec\.ts$/;
/** Viewport-agnostic legacy specs also run on 768/1440 as a smoke; the rest are phone-layout specs. */
const LEGACY_WIDE_SMOKE = /(auth|home|leaflet|moj-katalog|shell|chat)\.spec\.ts$/;
/** Tests inside those specs that assert phone geometry (equal phone gutters, a 2-column grid); they run on 390 only. */
const LEGACY_PHONE_ONLY = /chat layout: bubbles stay on their side|'Poglej vse' opens the recommendations tab: 2-column grid/;
const SETUP = /auth\.setup\.ts$/;
const forSuite = (p: Project, { auth = false } = {}): Project =>
  suite === "release" ? { ...p, testMatch: RELEASE_SPECS, testIgnore: auth ? SETUP : [SETUP, RELEASE_ONCE], grepInvert: undefined } : p;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // S9 A5-06: scripts/e2e/run.mjs sets E2E_JSON_REPORT per matrix entry and holds the skip count to a baseline.
  reporter: process.env.E2E_JSON_REPORT ? [["list"], ["json", { outputFile: process.env.E2E_JSON_REPORT }]] : [["list"]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    // No page-level Origin (S9 A5-06): WebKit then fails the app's same-origin CORS-mode fetches "due to access control
    // checks". Browsers send Origin on POST themselves; API-request POSTs (no Origin of their own, and state-changing
    // routes reject a missing one) pass it explicitly.
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: SETUP },
    forSuite({
      name: "mobile-390",
      dependencies: ["setup"],
      testIgnore: [SETUP, RELEASE_SPECS],
      use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, storageState: AUTH_STATE_FILE },
    }, { auth: true }),
    // iOS engine (every iPhone browser, incl. Chrome on iOS, is WebKit). Real phones lose ~150-190 px of height to
    // browser chrome, so it runs at a realistic visible viewport. S9 A5-06: part of the release suite (every release
    // spec incl. release-auth); legacy suite: the -mobile specs. Firefox is not installed yet (A5-07).
    forSuite({
      name: "webkit-iphone",
      dependencies: ["setup"],
      testMatch: /-mobile\.spec\.ts$/,
      use: { browserName: "webkit" as const, viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, hasTouch: true, storageState: AUTH_STATE_FILE },
    }, { auth: true }),
    // Release suite: the release flows (V2 access/streaming/fallback, archive mode, storage isolation) and a responsive
    // smoke of every screen on all three viewports. Legacy suite: the viewport-agnostic legacy specs as a smoke.
    forSuite({
      name: "tablet-768",
      dependencies: ["setup"],
      testMatch: LEGACY_WIDE_SMOKE,
      grepInvert: LEGACY_PHONE_ONLY,
      use: { browserName: "chromium", viewport: { width: 768, height: 1024 }, deviceScaleFactor: 2, hasTouch: true, storageState: AUTH_STATE_FILE },
    }),
    forSuite({
      name: "desktop-1440",
      dependencies: ["setup"],
      testMatch: LEGACY_WIDE_SMOKE,
      grepInvert: LEGACY_PHONE_ONLY,
      use: { browserName: "chromium", viewport: { width: 1440, height: 900 }, storageState: AUTH_STATE_FILE },
    }),
  ],
  // Runs against the production build (`npm run build`); the clock comes from SPARKO_TEST_NOW.
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : [
        // TEST-ONLY in-memory Upstash stand-in (accounts, sessions, stats live here).
        {
          command: "npx tsx tests/support/fake-upstash-server.ts",
          port: E2E_UPSTASH_PORT,
          // Suite runs always start a fresh fake (a reused one could hold another run's accounts); ad-hoc runs may reuse.
          reuseExistingServer: !process.env.E2E_SUITE,
          timeout: 60_000,
          env: { E2E_UPSTASH_PORT: String(E2E_UPSTASH_PORT) },
        },
        {
          command: `npx next start -p ${PORT}`,
          url: baseURL,
          // The npm suite scripts (E2E_SUITE set) never reuse a running server: it might run another clock or mode.
          reuseExistingServer: !process.env.E2E_SUITE,
          timeout: 120_000,
          // Ensure the fallback path is exercised deterministically in tests.
          env: {
            ANTHROPIC_API_KEY: "",
            SPARKO_PAID_API: "",
            NODE_ENV: "production",
            SPARKO_TEST_NOW: TEST_NOW,
            // L5: a production build honours SPARKO_TEST_NOW only with this explicit E2E opt-in (src/lib/clock.ts).
            SPARKO_TEST_CLOCK: TEST_NOW ? "1" : "",
            CHAT_BURST_LIMIT: "200",
            // TEST-ONLY auth backend (applies only when Playwright starts the server itself).
            UPSTASH_REDIS_REST_URL: E2E_UPSTASH_URL,
            UPSTASH_REDIS_REST_TOKEN: E2E_UPSTASH_TOKEN,
            SPARKO_STORE_PREFIX: E2E_STORE_PREFIX,
            SPARKO_AUTH_SECRET: E2E_SECRET,
            // Chat V2 access (server-decided). Default "internal": admins + E2E_V2_INTERNAL_USER get V2, the shared
            // reviewer stays on V1, so the older specs keep testing V1. Re-run with E2E_CHAT_V2_MODE=off|all.
            CHAT_V2_MODE: E2E_CHAT_V2_MODE,
            // Answer pipeline, set explicitly so an outer shell value cannot pick it (E2E_CHAT_V2_PIPELINE, default legacy).
            CHAT_V2_PIPELINE: E2E_CHAT_V2_PIPELINE,
            CHAT_V2_INTERNAL: E2E_V2_INTERNAL_USER,
            CHAT_V2_ALLOWLIST: "",
            CHAT_V2_ENABLED: "",
          },
        },
      ],
});
