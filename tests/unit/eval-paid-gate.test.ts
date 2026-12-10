/**
 * S9 A5-02: both older eval runners refuse to spend unless SPARKO_PAID_API=1 AND an explicit --budget-usd were given,
 * and they refuse BEFORE any SDK client, engine, build, fake store or server exists. Never runs paid mode (0 USD):
 * every case here is a refusal, and the provider SDK is mocked to throw if it were ever constructed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdkBuilt = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    constructor() {
      sdkBuilt();
      throw new Error("provider SDK constructed during a refused run");
    }
  },
}));

const ROOT = resolve(__dirname, "../..");
let tmp: string;
let errors: string[];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "a5-02-"));
  errors = [];
  sdkBuilt.mockClear();
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  rmSync(tmp, { recursive: true, force: true });
});

describe("evals/run.ts paid gate", () => {
  const NO_SWITCH = { ANTHROPIC_API_KEY: "sk-test-not-a-key" } as Record<string, string | undefined>;
  const cases: { name: string; argv: string[]; env: Record<string, string | undefined>; reason: RegExp }[] = [
    { name: "--live without SPARKO_PAID_API", argv: ["--engine", "v1", "--live", "--budget-usd", "1"], env: NO_SWITCH, reason: /SPARKO_PAID_API=1 is not set/ },
    { name: "--judge alone without SPARKO_PAID_API", argv: ["--engine", "v1", "--judge"], env: NO_SWITCH, reason: /SPARKO_PAID_API=1 is not set/ },
    { name: "V2 --live without SPARKO_PAID_API", argv: ["--engine", "v2", "--live", "--budget-usd", "1"], env: NO_SWITCH, reason: /SPARKO_PAID_API=1 is not set/ },
    { name: "--live with the switch but no budget (no implicit $3)", argv: ["--engine", "v1", "--live"], env: { ...NO_SWITCH, SPARKO_PAID_API: "1" }, reason: /--budget-usd > 0 is required/ },
    { name: "--judge with the switch but no budget", argv: ["--judge"], env: { ...NO_SWITCH, SPARKO_PAID_API: "1" }, reason: /--budget-usd > 0 is required/ },
  ];
  for (const c of cases) {
    it(`refuses ${c.name} with exit 2 before any provider or output exists`, async () => {
      const { main } = await import("../../evals/run");
      const out = join(tmp, "out");
      await main([...c.argv, "--out", out], c.env);
      expect(process.exitCode).toBe(2);
      expect(errors.join("\n")).toMatch(c.reason);
      expect(errors.join("\n")).toMatch(/Nothing run, 0 USD spent/);
      expect(sdkBuilt).not.toHaveBeenCalled();
      expect(existsSync(out)).toBe(false);
    });
  }

  it("does not read .env any more", async () => {
    const src = (await import("node:fs")).readFileSync(join(ROOT, "evals/run.ts"), "utf8");
    expect(src).not.toMatch(/function loadEnv|loadEnv\(\)/);
    expect(src).not.toMatch(/budgetUsd: 3\b/);
  });
});

describe("evals/browser/run.ts paid gate (CLI, exits before build/store/server)", () => {
  const run = (args: string[], extra: Record<string, string>) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_API_KEY: "", ...extra };
    if (!("SPARKO_PAID_API" in extra)) delete env.SPARKO_PAID_API;
    return spawnSync(process.execPath, [join(ROOT, "node_modules/tsx/dist/cli.mjs"), "evals/browser/run.ts", ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 });
  };

  it("refuses without SPARKO_PAID_API even with a budget", () => {
    const out = join(tmp, "out");
    const r = run(["--budget-usd", "1", "--skip-build", "--out", out], {});
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/SPARKO_PAID_API=1 is not set/);
    expect(r.stderr).toMatch(/Nothing built or started, 0 USD spent/);
    expect(existsSync(out)).toBe(false);
    expect(r.stdout).not.toMatch(/server up|signed in/);
  });

  it("refuses with the switch but no budget", () => {
    const out = join(tmp, "out");
    const r = run(["--skip-build", "--out", out], { SPARKO_PAID_API: "1" });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--budget-usd > 0 is required/);
    expect(existsSync(out)).toBe(false);
  });
});
