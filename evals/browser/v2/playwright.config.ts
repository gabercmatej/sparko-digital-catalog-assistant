import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";

/**
 * S7 real-application browser harness (Lead 5). Started by `npx tsx evals/browser/v2/harness.ts`, which owns the
 * local server (port 3210), the test-only fake Upstash (3211) and the disposable reviewer session; it passes the base
 * URL, the session and the output paths through the environment. Do not point this config at another server.
 */
const baseURL = process.env.S7_V2_BASE_URL ?? "http://localhost:3210";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.e2e\.ts$/,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  // Never inside the repo: the harness sets this to its --out directory.
  outputDir: process.env.S7_V2_ARTIFACTS ?? join(tmpdir(), "s7l5-playwright"),
  use: { baseURL, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [
    { name: "mobile-390", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
    { name: "desktop-1440", use: { browserName: "chromium", viewport: { width: 1440, height: 900 } } },
  ],
});
