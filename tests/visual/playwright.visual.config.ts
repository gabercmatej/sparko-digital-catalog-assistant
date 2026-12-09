import path from "node:path";
import { defineConfig } from "@playwright/test";
import base from "../../playwright.config";
import { AUTH_STATE_FILE } from "../e2e/auth-credentials";

/**
 * Visual guard config (S8). Reuses the base config's webServer / baseURL / headers.
 * Env: VISUAL_BASELINE_DIR (absolute dir of the golden PNGs), VISUAL_OUT_DIR (raw PNG + dom.txt + media json), VISUAL_GROUPS (mobile,desktop).
 * Always run with E2E_TEST_NOW=2026-12-09 so the server clock is deterministic.
 */
const baselineDir = process.env.VISUAL_BASELINE_DIR;
if (!baselineDir) throw new Error("VISUAL_BASELINE_DIR (absolute path) is required");

// The base config sits in the repo root; the servers must start there, not in tests/visual.
const root = path.resolve(__dirname, "../..");
const webServer = Array.isArray(base.webServer) ? base.webServer.map((w) => ({ ...w, cwd: root })) : base.webServer;

export default defineConfig({
  ...base,
  webServer,
  testDir: ".",
  snapshotPathTemplate: `${baselineDir.replace(/\\/g, "/")}/{arg}{ext}`,
  reporter: [["list"]],
  workers: 1,
  fullyParallel: false,
  projects: [
    { name: "setup", testDir: "../e2e", testMatch: /auth\.setup\.ts$/ },
    { name: "visual", dependencies: ["setup"], testMatch: /.*\.spec\.ts$/, use: { browserName: "chromium", storageState: AUTH_STATE_FILE } },
  ],
});
