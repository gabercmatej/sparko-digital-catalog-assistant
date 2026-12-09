// Guard: no Playwright project, e2e runner or QA/perf script may start a Next server that can reach a paid provider.
// Every server launch must force ANTHROPIC_API_KEY and SPARKO_PAID_API to "" (S8 cost-control rule). Same logic as
// release-check item j (scripts/release/lib.mjs).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { e2eRunnerEnvProblems, keyBlankingProblems } from "../../scripts/release/lib.mjs";

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== "node_modules" && !e.name.startsWith(".")) walk(rel, out); }
    else if (/\.(?:[cm]?[jt]s)$/.test(e.name)) out.push(rel);
  }
  return out;
}

describe("keyBlankingProblems (synthetic)", () => {
  it("passes a launch with both keys blanked", () => {
    const t = `start("npx", ["next", "start", "-p", "3250"], { ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" });`;
    expect(keyBlankingProblems(t)).toEqual({ launches: 1, problems: [] });
  });
  it("fails a launch without blanking", () => {
    const r = keyBlankingProblems("command: `npx next start -p ${PORT}`,\nenv: { E2E: '1' },");
    expect(r.launches).toBe(1);
    expect(r.problems.join(" ")).toMatch(/ANTHROPIC_API_KEY/);
    expect(r.problems.join(" ")).toMatch(/SPARKO_PAID_API/);
  });
  it("fails a key passed through from the environment", () => {
    const t = `spawn("npm run dev", { env: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, SPARKO_PAID_API: "" } })`;
    expect(keyBlankingProblems(t).problems).toContain("ANTHROPIC_API_KEY is assigned a non-empty value");
  });
  it("fails two launches with only one blanked env", () => {
    const t = [`a = { ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" }; spawn("node_modules/next/dist/bin/next", "start")`, "spawn(`next dev`)"].join("\n");
    expect(keyBlankingProblems(t).problems.length).toBe(2);
  });
  it("ignores launches mentioned only in comments", () => {
    expect(keyBlankingProblems("// run `next start` first\n * then npm run dev\nconst u = 'http://localhost'; // next start")).toEqual({ launches: 0, problems: [] });
  });
});

describe("e2eRunnerEnvProblems (synthetic)", () => {
  it("fails a run() call that bypasses the blanked base env", () => {
    const t = [
      `const base = { ...process.env, ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" };`,
      `if (run("npm run build", base) !== 0) process.exit(1);`,
      "const code = run(`npx playwright test`, { ...process.env, E2E_SUITE: s });",
    ].join("\n");
    expect(e2eRunnerEnvProblems(t)).toHaveLength(1);
  });
  it("fails a base env that does not blank the key", () => {
    expect(e2eRunnerEnvProblems(`const base = { ...process.env, SPARKO_PAID_API: "" };\nrun("x", base);`)).toEqual(['base env does not force ANTHROPIC_API_KEY: ""']);
  });
});

describe("repository: every server launch blanks the paid key", () => {
  // This file's synthetic cases contain launch strings on purpose; it is the only exclusion.
  const SELF = "tests/unit/e2e-key-guard.test.ts";
  const files = ["playwright.config.ts", ...walk("scripts"), ...walk("tests")].filter((f) => f !== SELF && fs.existsSync(path.join(ROOT, f)));

  it("playwright.config.ts starts next with both keys forced empty", () => {
    const r = keyBlankingProblems(read("playwright.config.ts"));
    expect(r.launches).toBeGreaterThanOrEqual(1);
    expect(r.problems).toEqual([]);
  });

  it("scripts/e2e/run.mjs passes the blanked env to the build and every Playwright run", () => {
    expect(e2eRunnerEnvProblems(read("scripts/e2e/run.mjs"))).toEqual([]);
  });

  it("no script or test under scripts/ or tests/ launches a server without blanking", () => {
    const bad = files.flatMap((f) => keyBlankingProblems(read(f)).problems.map((p) => `${f}: ${p}`));
    expect(bad).toEqual([]);
  });

  it("finds the known launchers (guard is not vacuous)", () => {
    const launchers = files.filter((f) => keyBlankingProblems(read(f)).launches > 0);
    expect(launchers).toEqual(expect.arrayContaining(["playwright.config.ts", "scripts/qa/screens.mjs"]));
  });
});
