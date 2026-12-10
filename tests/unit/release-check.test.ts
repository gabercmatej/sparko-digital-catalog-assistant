import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ignoredImportProblems, resolveImport, tsconfigPaths,
  forbiddenPathReason, isIgnored, parseDiffAdded, parseIgnore, parseLsTree, redact, scanLine, summaryLine, devArtifactReason, inPlaceAssetChanges,
} from "../../scripts/release/lib.mjs";

// Fake values are assembled at runtime so this file never contains a real-looking key literal.
const fakeAnthropic = "sk-" + "ant-api03-" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const fakeVercel = "vc" + "p_" + "a1B2c3D4e5F6g7H8i9J0k1L2";

describe("secret scanner", () => {
  it("detects provider-prefixed keys and redacts them", () => {
    const f = scanLine(`const k = "${fakeAnthropic}";`, "src/x.ts");
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe("FAIL");
    expect(f[0].snippet).not.toContain(fakeAnthropic);
    expect(f[0].snippet).not.toContain(fakeAnthropic.slice(8));
    expect(scanLine(`VERCEL=${fakeVercel}`, "x.sh")[0].rule).toBe("vercel-token");
  });
  it("detects private keys, redis URLs with credentials and named env assignments", () => {
    // Fixtures are split so the literal never appears in an added line (release-check b scans this file too).
    expect(scanLine("-----BEGIN RSA " + "PRIVATE KEY-----", "a.txt")[0].rule).toBe("private-key");
    const url = scanLine("redis://default:" + "Zq8wLm2Xv9Kp" + "@host.upstash.io:6379", "a.ts");
    expect(url[0].rule).toBe("redis-url-credentials");
    expect(url[0].snippet).not.toContain("Zq8wLm2Xv9Kp");
    const env = scanLine("UPSTASH_REDIS_REST_TOKEN=AbCdEf123456GhIjKl7890", ".github/x.yml");
    expect(env[0].severity).toBe("FAIL");
    expect(env[0].snippet).not.toContain("AbCdEf123456GhIjKl7890");
    expect(scanLine("SPARKO_AUTH_SECRET=Qw3rTy8UiOp5AsDf9GhJk", "ci.yml")).toHaveLength(1);
  });
  it("detects high-entropy secret assignments but not slugs or placeholders", () => {
    expect(scanLine('const apiKey = "' + "Xk9" + "Qm2Lp7Zt4Vw8Rn5Bc3Hd6Jf1Ga0Se9Yu" + '";', "src/a.ts")).toHaveLength(1);
    expect(scanLine('"identityKey": "mleko-alpsko-trajno-3-5-mm-1l-polnomastno-spar"', "src/a.ts")).toHaveLength(0);
    expect(scanLine("UPSTASH_REDIS_REST_TOKEN=<your token here>", "README.md")).toHaveLength(0);
    expect(scanLine("UPSTASH_REDIS_REST_TOKEN: E2E_UPSTASH_TOKEN,", "scripts/x.ts")).toHaveLength(0);
    expect(scanLine("KV_REST_API_TOKEN=${KV_TOKEN}", "x.yml")).toHaveLength(0);
    // A blanked shell assignment is empty: the next token is not its value.
    expect(scanLine("ANTHROPIC_API_KEY= E2E_PORT=3250 E2E_SKIP_BUILD=1 npm run test:e2e:release", "docs/x.md")).toHaveLength(0);
    expect(scanLine('ANTHROPIC_API_KEY = "Ab12Cd34Ef56Gh78"', "scripts/x.ts")).toHaveLength(1);
    expect(scanLine("ANTHROPIC_API_KEY=Ab12Cd34Ef56Gh78", "x.sh")).toHaveLength(1);
  });
  it("does not flag the known fake test values", () => {
    expect(scanLine('const token = "fake-token";', "tests/support/x.ts")).toHaveLength(0);
    expect(scanLine('SPARKO_AUTH_SECRET="e2e-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz"', "tests/e2e/auth-credentials.ts")).toHaveLength(0);
  });
  it("downgrades assignment hits in test paths to WARN, never prefix keys", () => {
    expect(scanLine("ANTHROPIC_API_KEY: 'test-key-value-1234'", "tests/unit/a.test.ts")[0]?.severity).toBe("WARN");
    expect(scanLine(`k="${fakeAnthropic}"`, "tests/unit/a.test.ts")[0].severity).toBe("FAIL");
  });
  it("redact never returns the full value", () => {
    expect(redact("supersecretvalue")).not.toContain("supersecretvalue");
    expect(redact("abc")).toBe("****");
  });
  it("flags forbidden added paths", () => {
    expect(forbiddenPathReason(".secrets/x.txt")).toBeTruthy();
    expect(forbiddenPathReason(".env.local")).toBeTruthy();
    expect(forbiddenPathReason("certs/a.pem")).toBeTruthy();
    expect(forbiddenPathReason(".env.example")).toBeNull();
    expect(forbiddenPathReason("src/env.ts")).toBeNull();
  });
});

describe("diff parser and artifacts", () => {
  it("parses added lines with line numbers", () => {
    const diff = ["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1,0 +5,2 @@", "+one", "+two", "@@ -9 +20 @@", "-old", "+new"].join("\n");
    expect(parseDiffAdded(diff)).toEqual([
      { file: "x.ts", line: 5, text: "one" }, { file: "x.ts", line: 6, text: "two" }, { file: "x.ts", line: 20, text: "new" },
    ]);
  });
  it("classifies dev artifacts and parses ls-tree", () => {
    expect(devArtifactReason(".next/x.js")).toBeTruthy();
    expect(devArtifactReason("a/test-results/b.png")).toBeTruthy();
    expect(devArtifactReason("run.log")).toBeTruthy();
    expect(devArtifactReason("src/app/page.tsx")).toBeNull();
    expect(parseLsTree("100644 blob abcdef1234   1234\tpublic/a b.png\n")).toEqual([{ path: "public/a b.png", size: 1234 }]);
  });
  it("summary line", () => {
    expect(summaryLine("abc1234", [{ status: "PASS" }, { status: "WARN" }, { status: "FAIL" }])).toBe("RELEASE-CHECK abc1234 FAIL (1 fail, 1 warn)");
    expect(summaryLine("abc1234", [{ status: "PASS" }])).toBe("RELEASE-CHECK abc1234 PASS (0 fail, 0 warn)");
  });
});

describe(".vercelignore matcher", () => {
  const rules = parseIgnore(["# c", "/evals/browser", "node_modules", "*.log", "/work/", "docs/**/*.tmp", "!keep.log", "/public/x/"].join("\n"));
  it("anchored dir excludes everything below", () => {
    expect(isIgnored("evals/browser/a/b.ts", rules)).toBe(true);
    expect(isIgnored("evals/cases/a.json", rules)).toBe(false);
  });
  it("unanchored names match at any depth", () => {
    expect(isIgnored("a/b/node_modules/x/y.js", rules)).toBe(true);
    expect(isIgnored("deep/dir/run.log", rules)).toBe(true);
  });
  it("negation wins when later", () => {
    expect(isIgnored("keep.log", rules)).toBe(false);
  });
  it("dir-only rule does not match a file with the same name; globs", () => {
    expect(isIgnored("work", rules)).toBe(false);
    expect(isIgnored("work/a.txt", rules)).toBe(true);
    expect(isIgnored("docs/a/b/c.tmp", rules)).toBe(true);
    expect(isIgnored("docs/c.md", rules)).toBe(false);
    expect(isIgnored("public/x/y.png", rules)).toBe(true);
  });
});

describe("in-place cached asset changes", () => {
  it("flags only modified files under public/products and public/catalog", () => {
    const text = [
      "M\tpublic/products/v2/suhe-fige-200g-p01-4926/320.webp",
      "A\tpublic/products/v2/new-p01-5026/320.webp",
      "D\tpublic/catalog/spar-4026/p01.webp",
      "M\tpublic/catalog/spar-4926/katalog.pdf",
      "M\tpublic/icons/logo.svg",
      "M\tsrc/public/products/x.webp",
      "",
    ].join("\n");
    expect(inPlaceAssetChanges(text)).toEqual([
      "public/products/v2/suhe-fige-200g-p01-4926/320.webp",
      "public/catalog/spar-4926/katalog.pdf",
    ]);
    expect(inPlaceAssetChanges("")).toEqual([]);
  });
});

describe("k. kept TS never imports a .vercelignore'd file", () => {
  const root = path.resolve(__dirname, "../..");
  const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
  const HISTORICAL = ["scripts/perf/chat-route-latency.ts", "scripts/qa/screens-provision.ts"];
  const CRED = "tests/e2e/auth-credentials.ts";
  const ALIAS = { "@/*": ["./src/*"] };
  const realIgnore = read(".vercelignore");
  const check = (files: Record<string, string>, ignore: string, extraTracked: string[] = []) =>
    ignoredImportProblems(new Map(Object.entries(files)), new Set([...Object.keys(files), ...extraTracked]), parseIgnore(ignore), ALIAS);

  it("the real 2026-12-09 cases pass with the current .vercelignore and fail without their exclusions", () => {
    const files = Object.fromEntries(HISTORICAL.map((p) => [p, read(p)]));
    expect(fs.existsSync(path.join(root, CRED))).toBe(true);
    expect(check(files, realIgnore, [CRED])).toEqual([]);
    const before = realIgnore.split(/\r?\n/).filter((l) => !HISTORICAL.some((h) => l === `/${h}`)).join("\n");
    expect(before).not.toBe(realIgnore.replace(/\r\n/g, "\n"));
    const problems = check(files, before, [CRED]);
    expect(problems.map((p) => [p.from, p.target])).toEqual(HISTORICAL.map((h) => [h, CRED]));
    expect(problems[0].spec).toBe("../../tests/e2e/auth-credentials");
  });

  it("type-only imports, re-exports and type queries still fail (tsc needs the file)", () => {
    const files = {
      "scripts/a.ts": 'import type { Account } from "../tests/e2e/auth-credentials";\n',
      "scripts/b.ts": 'export type { Account } from "../tests/e2e/auth-credentials";\n',
      "scripts/c.ts": 'type T = typeof import("../tests/e2e/auth-credentials");\n',
      "scripts/d.tsx": 'import { type Account } from "../tests/e2e/auth-credentials.js";\n',
    };
    expect(check(files, "/tests", [CRED]).map((p) => p.from)).toEqual(Object.keys(files));
  });

  it("npm packages are ignored, even when named like an excluded directory", () => {
    const files = { "src/x.ts": 'import { test } from "@playwright/test";\nimport t from "tests";\nimport n from "next/server";\nimport w from "work";\n' };
    expect(check(files, "/tests\n/work\nnode_modules", ["tests/index.ts", "work.ts"])).toEqual([]);
    expect(resolveImport("src/x.ts", "tests", new Set(["tests/index.ts"]), ALIAS)).toBeNull();
  });

  it("tsconfig path aliases, index files, JSON imports and dynamic imports resolve to excluded files", () => {
    const files = {
      "src/app/page.tsx": 'import { h } from "@/dev/helpers";\n',
      "scripts/eval.ts": 'import cases from "../evals/cases/set.json";\nconst m = await import("../planning");\n',
    };
    const problems = check(files, "/src/dev\n/evals/cases\n/planning", ["src/dev/helpers/index.ts", "evals/cases/set.json", "planning/index.ts"]);
    expect(problems.map((p) => p.target)).toEqual(["evals/cases/set.json", "planning/index.ts", "src/dev/helpers/index.ts"]);
  });

  it("ignores commented-out imports, strings, excluded importers and kept targets", () => {
    const files = {
      "src/ok.ts": '// import x from "../tests/e2e/auth-credentials";\n/* import y from "../tests/e2e/auth-credentials"; */\nconst s = "import z from \'../tests/e2e/auth-credentials\'";\nimport { k } from "./kept";\n',
      "src/kept.ts": "export const k = 1;\n",
      "tests/e2e/spec.ts": 'import { a } from "./auth-credentials";\n',
    };
    expect(check(files, "/tests", [CRED])).toEqual([]);
  });

  it("reads tsconfig paths from JSON with comments", () => {
    expect(tsconfigPaths('{ // c\n "compilerOptions": { "paths": { "@/*": ["./src/*"] }, },\n}')).toEqual(ALIAS);
    expect(tsconfigPaths("{ not json")).toBeNull();
  });
});

// ------------------------------------------------------------------------------ S9 Lead 5 (A5-03)
import { spawnSync } from "node:child_process";
import { pickReleaseBase, checkExitCode, LEGACY_BASE } from "../../scripts/release/lib.mjs";
import { gateSteps, runGate, shellRunner } from "../../scripts/release/gate.mjs";

describe("S9 A5-03: release base, SKIP is not PASS, release gate", () => {
  it("base: newest release tag below the commit, never the commit's own tag; legacy fallback", () => {
    const refs = [
      "s9-hotfix f91ddcd000000000000000000000000000000000 ",
      "s8-m2 e7d4b93000000000000000000000000000000000 ",
      "s7-rc2 d6e4fca000000000000000000000000000000000 ",
    ];
    expect(pickReleaseBase(refs, "aaaaaaa1111111111111111111111111111111111")).toEqual({ base: "s9-hotfix", source: "tag" });
    // The release commit itself carries s9-hotfix: compare with the previous release.
    expect(pickReleaseBase(refs, "f91ddcd000000000000000000000000000000000").base).toBe("s8-m2");
    // An annotated tag is matched by its peeled commit; non-release tags and rc tags are ignored.
    expect(pickReleaseBase(["s9-x 1111111 f91ddcd0", "v1.0 2222222 ", "s7-rc2 d6e4fca "], "f91ddcd0").base).toBe(LEGACY_BASE);
    expect(pickReleaseBase([], "abc")).toEqual({ base: LEGACY_BASE, source: "fallback" });
  });

  it("summary and exit: a SKIP is INCOMPLETE, and --strict exits 1 on it", () => {
    const skipped = [{ status: "PASS" }, { status: "SKIP" }, { status: "SKIP" }];
    expect(summaryLine("abc1234", skipped)).toBe("RELEASE-CHECK abc1234 INCOMPLETE (0 fail, 0 warn, 2 skip)");
    expect(summaryLine("abc1234", [...skipped, { status: "FAIL" }])).toBe("RELEASE-CHECK abc1234 FAIL (1 fail, 0 warn, 2 skip)");
    expect(checkExitCode(skipped)).toBe(0);
    expect(checkExitCode(skipped, true)).toBe(1);
    expect(checkExitCode([{ status: "PASS" }, { status: "WARN" }], true)).toBe(0);
    expect(checkExitCode([{ status: "FAIL" }])).toBe(1);
  });

  it("--skip-build-checks reports f and h as SKIP (not PASS) and --strict fails the run", () => {
    const run = (...extra: string[]) => spawnSync(process.execPath, ["scripts/release/release-check.mjs", "--skip-build-checks", "--json", ...extra], { encoding: "utf8", env: { ...process.env, ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "" } });
    const r = run();
    const out = JSON.parse(r.stdout);
    const byId = Object.fromEntries(out.results.map((x: { id: string; status: string }) => [x.id, x.status]));
    expect(byId.f).toBe("SKIP");
    expect(byId.h).toBe("SKIP");
    expect(out.summary).toMatch(/ (INCOMPLETE|FAIL) \(/);
    expect(out.summary).not.toMatch(/ PASS \(/);
    expect(out.baseSource).toMatch(/^(tag|fallback)$/);
    const strict = run("--strict");
    expect(strict.status).toBe(1);
  }, 120_000);

  it("gate steps: typecheck, lint, unit, build, strict release-check, release E2E reusing the build", () => {
    const steps = gateSteps({ NODE_ENV: "test", E2E_PORT: "3250" });
    expect(steps.map((s) => s.id)).toEqual(["typecheck", "lint", "unit", "build", "release-check", "e2e-release"]);
    expect(steps.find((s) => s.id === "release-check")!.cmd).toContain("--strict");
    expect(steps.at(-1)!.env).toMatchObject({ E2E_SKIP_BUILD: "1", E2E_PORT: "3250" });
  });

  it("a failing step makes the gate exit non-zero, later steps do not run, and no step sees a key", () => {
    const seen: { cmd: string; key?: string; paid?: string }[] = [];
    const runner = (cmd: string, env: Record<string, string | undefined>) => {
      seen.push({ cmd, key: env.ANTHROPIC_API_KEY, paid: env.SPARKO_PAID_API });
      return cmd === "b" ? 3 : 0;
    };
    const steps = [{ id: "a", cmd: "a" }, { id: "b", cmd: "b" }, { id: "c", cmd: "c" }];
    const { code, results } = runGate(steps, runner, { env: { NODE_ENV: "test", ANTHROPIC_API_KEY: "x", SPARKO_PAID_API: "1" }, log: () => {} });
    expect(code).not.toBe(0);
    expect(results.map((r: { status: string }) => r.status)).toEqual(["PASS", "FAIL", "NOT RUN"]);
    expect(seen.map((s) => s.cmd)).toEqual(["a", "b"]);
    expect(seen.every((s) => s.key === "" && s.paid === "")).toBe(true);
    expect(runGate(steps.slice(0, 1), runner, { log: () => {} }).code).toBe(0);
  });

  it("the real shell runner propagates a failing command's exit code to the gate", () => {
    const node = JSON.stringify(process.execPath);
    const { code, results } = runGate(
      [{ id: "ok", cmd: `${node} -e "process.exit(0)"` }, { id: "bad", cmd: `${node} -e "process.exit(7)"` }, { id: "never", cmd: `${node} -e "process.exit(0)"` }],
      shellRunner, { log: () => {} },
    );
    expect(code).toBe(1);
    expect(results.map((r: { status: string; exit?: number }) => [r.status, r.exit])).toEqual([["PASS", undefined], ["FAIL", 7], ["NOT RUN", undefined]]);
  });
});

// ------------------------------------------------------------------------------ S9 Lead 5 (A5-05)
import { readFileSync } from "node:fs";
import { rollbackDocProblems } from "../../scripts/release/lib.mjs";

describe("S9 A5-05: l. ROLLBACK.md names the release base", () => {
  const sha = "f91ddcd1234567890abcdef1234567890abcdef1";
  it("passes when the doc names the base sha and tag", () => {
    expect(rollbackDocProblems("Release base: `f91ddcd` (tag `s9-hotfix`)", { baseSha: sha, baseName: "s9-hotfix" })).toEqual([]);
  });
  it("fails when the doc still points at an older release", () => {
    const p = rollbackDocProblems("Rollback anchor e7d4b93 (tag s8-m2)", { baseSha: sha, baseName: "s9-hotfix" });
    expect(p.map((x: { level: string }) => x.level)).toEqual(["FAIL", "WARN"]);
  });
  it("fails on a missing doc or unresolved base; a sha base needs no tag", () => {
    expect(rollbackDocProblems(null, { baseSha: sha })[0].level).toBe("FAIL");
    expect(rollbackDocProblems("f91ddcd", { baseSha: null, baseName: "s9-hotfix" })[0].level).toBe("FAIL");
    expect(rollbackDocProblems("base f91ddcd", { baseSha: sha, baseName: "f91ddcd" })).toEqual([]);
    expect(rollbackDocProblems("xf91ddcd", { baseSha: sha })[0].level).toBe("FAIL");
  });
  it("the committed ROLLBACK.md names the current base s9-hotfix / f91ddcd", () => {
    const doc = readFileSync("docs/release/ROLLBACK.md", "utf8");
    expect(rollbackDocProblems(doc, { baseSha: sha, baseName: "s9-hotfix" })).toEqual([]);
  });
});
