import fs from "node:fs";
import path from "node:path";
import { defineConfig, devices, type Project } from "@playwright/test";
import {
  AUTH_STATE_FILE,
  E2E_CHAT_V2_MODE,
  E2E_SECRET,
  E2E_STORE_PREFIX,
  E2E_UPSTASH_PORT,
  E2E_UPSTASH_TOKEN,
  E2E_UPSTASH_URL,
  E2E_V2_INTERNAL_USER,
} from "./tests/e2e/auth-credentials";

const PORT = Number(process.env.E2E_PORT ?? 3100);
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;

/**
 * Two suites, two builds (see docs/v2/RELEASE-RUNBOOK.md, "E2E builds"):
 * - release: tests/e2e/release-*.spec.ts against the REAL-date build (no NEXT_PUBLIC_SPARKO_DEMO_DATE), as deployed.
 * - legacy:  the older specs, written against the fixture catalog week, against the FIXTURE-date build
 *            (NEXT_PUBLIC_SPARKO_DEMO_DATE=2026-10-28). That build is test-only and is never deployed.
 * Use `npm run test:e2e:release` / `npm run test:e2e:legacy`: they build first. `npm run build` writes
 * .next/sparko-build.json; the suite comes from E2E_SUITE or, when unset, from that marker, and a mismatch is refused.
 */
type Suite = "legacy" | "release";
type BuildMarker = { kind: "fixture" | "real"; demoDate: string | null };
function readBuildMarker(): BuildMarker | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, ".next", "sparko-build.json"), "utf8")) as BuildMarker;
  } catch {
    return null;
  }
}
const marker = readBuildMarker();
const requested = process.env.E2E_SUITE;
if (requested && requested !== "legacy" && requested !== "release") throw new Error(`E2E_SUITE must be "legacy" or "release", got "${requested}"`);
const suite: Suite = (requested as Suite | undefined) ?? (marker?.kind === "fixture" ? "legacy" : "release");
if (!process.env.E2E_BASE_URL) {
  const need = suite === "legacy" ? "fixture" : "real";
  if (!marker) throw new Error(`No .next/sparko-build.json. Run \`npm run test:e2e:${suite}\` (it builds the right build first).`);
  if (marker.kind !== need) {
    throw new Error(`The ${suite} suite needs the ${need}-date build, but .next is a ${marker.kind}-date build. Run \`npm run test:e2e:${suite}\`.`);
  }
}
const RELEASE_SPECS = /release-.*\.spec\.ts$/;
/** Viewport-agnostic legacy specs also run on 768/1440 as a smoke; the rest are phone-layout specs. */
const LEGACY_WIDE_SMOKE = /(auth|home|leaflet|moj-katalog|shell|chat)\.spec\.ts$/;
/** Tests inside those specs that assert phone geometry (equal phone gutters, a 2-column grid); they run on 390 only. */
const LEGACY_PHONE_ONLY = /chat layout: bubbles stay on their side|'Poglej vse' opens the recommendations tab: 2-column grid/;
const SETUP = /auth\.setup\.ts$/;
const forSuite = (p: Project): Project =>
  suite === "release" ? { ...p, testMatch: RELEASE_SPECS, testIgnore: SETUP, grepInvert: undefined } : p;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL,
    trace: "off",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: SETUP },
    forSuite({
      name: "mobile-390",
      dependencies: ["setup"],
      testIgnore: [SETUP, RELEASE_SPECS],
      use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, storageState: AUTH_STATE_FILE },
    }),
    // iOS engine (every iPhone browser, incl. Chrome on iOS, is WebKit). Real phones lose ~150-190 px of
    // height to browser chrome, so the mobile layout specs run here at a realistic visible viewport too. Legacy suite only.
    ...(suite === "legacy"
      ? [
          {
            name: "webkit-iphone",
            dependencies: ["setup"],
            testMatch: /-mobile\.spec\.ts$/,
            use: { browserName: "webkit" as const, viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, hasTouch: true, storageState: AUTH_STATE_FILE },
          },
        ]
      : []),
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
  // Runs against a production build of the right kind (see the suite check above).
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : [
        // TEST-ONLY in-memory Upstash stand-in (accounts, sessions, stats live here).
        {
          command: "npx tsx tests/support/fake-upstash-server.ts",
          port: E2E_UPSTASH_PORT,
          reuseExistingServer: true,
          timeout: 60_000,
          env: { E2E_UPSTASH_PORT: String(E2E_UPSTASH_PORT) },
        },
        {
          command: `npx next start -p ${PORT}`,
          url: baseURL,
          // The npm suite scripts (E2E_SUITE set) never reuse a running server: it might serve another build.
          reuseExistingServer: !process.env.E2E_SUITE,
          timeout: 120_000,
          // Ensure the fallback path is exercised deterministically in tests.
          env: {
            ANTHROPIC_API_KEY: "",
            NODE_ENV: "production",
            CHAT_BURST_LIMIT: "200",
            // TEST-ONLY auth backend (applies only when Playwright starts the server itself).
            UPSTASH_REDIS_REST_URL: E2E_UPSTASH_URL,
            UPSTASH_REDIS_REST_TOKEN: E2E_UPSTASH_TOKEN,
            SPARKO_STORE_PREFIX: E2E_STORE_PREFIX,
            SPARKO_AUTH_SECRET: E2E_SECRET,
            // Chat V2 access (server-decided). Default "internal": admins + E2E_V2_INTERNAL_USER get V2, the shared
            // reviewer stays on V1, so the older specs keep testing V1. Re-run with E2E_CHAT_V2_MODE=off|all.
            CHAT_V2_MODE: E2E_CHAT_V2_MODE,
            CHAT_V2_INTERNAL: E2E_V2_INTERNAL_USER,
            CHAT_V2_ALLOWLIST: "",
            CHAT_V2_ENABLED: "",
          },
        },
      ],
});
