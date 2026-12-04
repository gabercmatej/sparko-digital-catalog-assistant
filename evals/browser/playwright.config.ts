import { defineConfig, devices } from "@playwright/test";

/**
 * Chat V2 browser harness (Quality lead). Started by `npx tsx evals/browser/run.ts`, which owns the server on port
 * 3203 (real provider, test-only fake store), the disposable s5disp- account and the budget; it passes the base URL and
 * the in-memory session state through the environment. Do not run this config on its own against another server.
 */
const baseURL = process.env.S5_BROWSER_BASE_URL ?? "http://localhost:3203";

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  timeout: 360_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: process.env.S5_BROWSER_ARTIFACTS ?? "test-results",
  use: { baseURL, trace: "off", screenshot: "only-on-failure" },
  projects: [
    { name: "mobile-390", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
    { name: "desktop-1440", use: { browserName: "chromium", viewport: { width: 1440, height: 900 } } },
  ],
});
