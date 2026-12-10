#!/usr/bin/env node
// Release gate: read-only checks of a commit before it goes to production (push to main = deploy).
// Usage: node scripts/release/release-check.mjs [--commit <sha>=HEAD] [--base <rev>=last release tag] [--json] [--skip-build-checks] [--strict] [--validate-data]
// S9 A5-03: skipped checks report SKIP (never PASS) and make the verdict INCOMPLETE; --strict (release:gate) exits 1 on any SKIP.
// Never modifies the tree, never checks anything out, never touches the network, never prints a secret value.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EXPECTED_DATA_RE, HOLDOUT_DIR_MARKER, HOLDOUT_PATH_RE, HOLDOUT_V7_MARKER, devArtifactReason, forbiddenPathReason,
  e2eRunnerEnvProblems, humanSize, inPlaceAssetChanges, isIgnored, keyBlankingProblems, parseDiffAdded, parseIgnore, parseLsTree, scanLine, summaryLine,
  TYPECHECKED_RE, ignoredImportProblems, tsconfigPaths, pickReleaseBase, checkExitCode, rollbackDocProblems,
} from "./lib.mjs";
import { checkReleaseFlags, evaluateFlags, resolveFlags } from "./flags.mjs"; // S9 A3-01
import { ljubljanaToday, markerDatasetCheck, parseRetentionConfig, retentionReviewCheck, sourcePdfCheck } from "./data-checks.mjs";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const flag = (name) => args.includes(name);
const JSON_OUT = flag("--json");
const SKIP_BUILD = flag("--skip-build-checks");
const STRICT = flag("--strict");
const ROOT = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
process.chdir(ROOT);

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const gitBuf = (...a) => execFileSync("git", a, { maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const gitOk = (...a) => spawnSync("git", a, { stdio: "ignore" }).status === 0;

const results = [];
const add = (id, title, status, summary, details = []) => results.push({ id, title, status, summary, details });
const worst = (...s) => (s.includes("FAIL") ? "FAIL" : s.includes("WARN") ? "WARN" : "PASS");
const cap = (list, n = 15) => (list.length > n ? [...list.slice(0, n), `... and ${list.length - n} more`] : list);

let sha;
try {
  sha = git("rev-parse", "--verify", `${opt("--commit", "HEAD")}^{commit}`).trim();
} catch {
  console.error(`release-check: cannot resolve commit ${opt("--commit", "HEAD")}`);
  process.exit(2);
}
const short = sha.slice(0, 7);
const { base: BASE, source: BASE_SOURCE } = releaseBase();

/** S9 A5-03: --base wins; otherwise the newest release tag below the commit (not the historical 41f5bd0). */
function releaseBase() {
  const given = opt("--base", null);
  if (given) return { base: given, source: "--base" };
  let refs = [];
  try { refs = git("for-each-ref", "--merged", sha, "--sort=-creatordate", "--format=%(refname:short) %(objectname) %(*objectname)", "refs/tags").split(/\r?\n/); } catch {}
  return pickReleaseBase(refs, sha);
}

// ---------------------------------------------------------------------------------------- a. identity
let baseOk = false;
try {
  const baseSha = git("rev-parse", "--verify", `${BASE}^{commit}`).trim();
  baseOk = gitOk("merge-base", "--is-ancestor", baseSha, sha);
  const commits = git("rev-list", "--count", `${baseSha}..${sha}`).trim();
  const files = git("diff", "--name-only", `${baseSha}..${sha}`).split("\n").filter(Boolean).length;
  add("a", "Commit identity", baseOk ? "PASS" : "FAIL",
    `commit ${sha}; base ${BASE}${BASE !== baseSha.slice(0, 7) ? ` (${baseSha.slice(0, 7)})` : ""} [${BASE_SOURCE}] ${baseOk ? "is" : "is NOT"} an ancestor; ${commits} commits, ${files} files changed in base..commit`,
    baseOk ? [] : ["The deployed base is not in this commit's history: a deploy would not be a fast-forward of production."]);
} catch (e) {
  add("a", "Commit identity", "FAIL", `base ${BASE} cannot be resolved (${String(e.message).split("\n")[0]})`);
}
const ancestorBase = baseOk ? BASE : null;

// --------------------------------------------------------------------------------------- b. secrets
{
  const diff = ancestorBase
    ? git("diff", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=AMR", `${BASE}..${sha}`)
    : "";
  const added = parseDiffAdded(diff);
  const names = ancestorBase ? git("diff", "--name-only", "--diff-filter=AR", `${BASE}..${sha}`).split("\n").filter(Boolean) : [];
  const details = [];
  let fail = 0, warn = 0;
  for (const p of names) {
    const why = forbiddenPathReason(p);
    if (why) {
      fail++;
      details.push(`FAIL path ${p}: ${why}`);
    }
  }
  const seen = new Set();
  for (const a of added) {
    for (const f of scanLine(a.text, a.file)) {
      const key = `${a.file}:${a.line}:${f.rule}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (f.severity === "FAIL") fail++;
      else warn++;
      details.push(`${f.severity} ${a.file}:${a.line} [${f.rule}] ...${f.snippet}...`);
    }
  }
  if (warn) details.push("WARN = assignment-style value in a test/fixture path that is not on the known-fake list: confirm it is fake. Provider-prefixed keys (sk-ant-, vcp_, ...) are FAIL everywhere.");
  add("b", "Secrets in diff", fail ? "FAIL" : warn ? "WARN" : "PASS",
    `${added.length} added lines scanned, ${names.length} added/renamed paths; ${fail} fail, ${warn} warn (values redacted)`, cap(details, 25));
}

// ------------------------------------------------------------------------------- c. eval / holdout
const vercelIgnoreText = (() => { try { return git("show", `${sha}:.vercelignore`); } catch { return ""; } })();
const ignoreRules = parseIgnore(vercelIgnoreText);
const treeAll = parseLsTree(git("ls-tree", "-r", "-l", sha));
{
  const details = [];
  let status = "PASS";
  const names = ancestorBase ? git("diff", "--name-only", "--diff-filter=AMR", `${BASE}..${sha}`).split("\n").filter(Boolean) : [];
  for (const p of names) {
    if (HOLDOUT_PATH_RE.test(p) && !/^(?:docs\/|scripts\/lint-eval-leak\.mjs$|scripts\/release\/|tests\/unit\/release-check)/.test(p)) {
      details.push(`WARN changed path mentions holdout: ${p}`);
      status = worst(status, "WARN");
    }
  }
  const added = ancestorBase ? parseDiffAdded(git("diff", "-U0", "--no-color", "--diff-filter=AMR", `${BASE}..${sha}`)) : [];
  for (const a of added) {
    if (/^(?:docs\/|scripts\/release\/|tests\/unit\/release-check)/.test(a.file)) continue;
    if (HOLDOUT_DIR_MARKER.test(a.text) || HOLDOUT_V7_MARKER.test(a.text)) {
      details.push(`WARN ${a.file}:${a.line} mentions the holdout directory or a v7+ holdout marker (line text not shown)`);
      status = worst(status, "WARN");
    }
  }
  const evalFiles = treeAll.filter((f) => f.path.startsWith("evals/"));
  const uploaded = evalFiles.filter((f) => !isIgnored(f.path, ignoreRules));
  const bytes = uploaded.reduce((s, f) => s + f.size, 0);
  const sensitive = uploaded.filter((f) => /holdout|\/results\/|\/cases\//i.test(f.path));
  details.push(`.vercelignore: ${uploaded.length}/${evalFiles.length} evals/ files (${humanSize(bytes)}) would be uploaded to Vercel`);
  if (sensitive.length) {
    status = worst(status, "WARN");
    details.push(`WARN uploaded eval content (cases/results/holdout-named): ${sensitive.length} files, e.g. ${sensitive.slice(0, 4).map((f) => f.path).join(", ")}`);
    details.push("Fix suggestion: exclude /evals/cases and /evals/results in .vercelignore (not all of /evals: tsc includes evals/*.ts during the Vercel build).");
  }
  const grep = spawnSync("git", ["grep", "-nE", "from [\"'][^\"']*evals/|require\\([\"'][^\"']*evals/", sha, "--", "src"], { encoding: "utf8" });
  const imports = (grep.stdout || "").split("\n").filter(Boolean);
  details.push(imports.length ? `FAIL-ish: src/ imports evals/ in ${imports.length} places` : "src/ has no import of evals/");
  if (imports.length) status = worst(status, "FAIL");
  const lint = spawnSync(process.execPath, ["scripts/lint-eval-leak.mjs"], { encoding: "utf8" });
  const lintLast = ((lint.stdout || "") + (lint.stderr || "")).trim().split("\n").slice(-2).join(" | ");
  details.push(`lint-eval-leak: exit ${lint.status} (${lintLast.slice(0, 200)})  [runs on the working tree]`);
  if (lint.status !== 0) status = worst(status, "FAIL");
  add("c", "Eval / holdout content", status, `${uploaded.length} eval files uploaded, ${imports.length} src imports of evals/, lint-eval-leak exit ${lint.status}`, cap(details, 20));
}

// ----------------------------------------------------------------------------- d. large / dev files
{
  const details = [];
  let status = "PASS";
  const addedRows = ancestorBase ? git("diff", "--name-status", "--no-renames", "--diff-filter=A", `${BASE}..${sha}`).split("\n").filter(Boolean).map((l) => l.split("\t")[1]) : [];
  const sizeOf = new Map(treeAll.map((f) => [f.path, f.size]));
  let dataBytes = 0, dataCount = 0;
  for (const p of addedRows) {
    const size = sizeOf.get(p) ?? 0;
    if (EXPECTED_DATA_RE.test(p)) { dataBytes += size; dataCount++; continue; }
    const why = devArtifactReason(p);
    if (why) { status = "FAIL"; details.push(`FAIL ${p}: ${why}`); }
    else if (size > 1024 * 1024) { status = worst(status, "WARN"); details.push(`WARN ${p}: ${humanSize(size)} (> 1 MB)`); }
  }
  const bigData = addedRows.filter((p) => EXPECTED_DATA_RE.test(p) && (sizeOf.get(p) ?? 0) > 1024 * 1024);
  if (dataCount) { status = worst(status, "WARN"); details.push(`WARN expected data: ${dataCount} added files under public/catalog|products|... totalling ${humanSize(dataBytes)} (${bigData.length} over 1 MB)`); }
  add("d", "Large / dev artifacts", status, `${addedRows.length} added files; ${dataCount} expected data (${humanSize(dataBytes)})`, cap(details, 20));
}

// ------------------------------------------------------------------------------ e. deployed payload
{
  const kept = treeAll.filter((f) => !isIgnored(f.path, ignoreRules));
  const total = kept.reduce((s, f) => s + f.size, 0);
  const sum = (re) => kept.filter((f) => re.test(f.path)).reduce((s, f) => (s.n++, s.b += f.size, s), { n: 0, b: 0 });
  const v2src = sum(/^public\/products\/v2-source\//);
  const v2 = sum(/^public\/products\/v2\//);
  const otherProducts = sum(/^public\/products\/(?!v2-source\/|v2\/)/);
  const details = [
    `tracked ${treeAll.length} files (${humanSize(treeAll.reduce((s, f) => s + f.size, 0))}); after .vercelignore ${kept.length} files, ${humanSize(total)}`,
    `public/products/v2-source: ${v2src.n} files, ${humanSize(v2src.b)}  (A-17: raw crops, unused by src? verify before excluding)`,
    `public/products/v2: ${v2.n} files, ${humanSize(v2.b)}`,
    `public/products other: ${otherProducts.n} files, ${humanSize(otherProducts.b)}`,
    "top 10 largest:",
    ...[...kept].sort((x, y) => y.size - x.size).slice(0, 10).map((f) => `  ${humanSize(f.size).padStart(8)}  ${f.path}`),
  ];
  const status = v2src.n > 0 ? "WARN" : "PASS";
  add("e", "Deployed payload", status, `${kept.length} files, ${humanSize(total)} upload; v2-source ${humanSize(v2src.b)} deployed`, details);
}

// ------------------------------------------------------------------------------- f. compiled flags
if (SKIP_BUILD) {
  add("f", "Compiled flags", "SKIP", "skipped (--skip-build-checks): not verified");
} else {
  const details = [];
  let status = "PASS";
  const buildId = path.join(".next", "BUILD_ID");
  const marker = path.join(".next", "sparko-build.json");
  if (!fs.existsSync(buildId)) {
    add("f", "Compiled flags", "FAIL", "no .next/BUILD_ID: run the release build first (this tool never builds)");
  } else {
    const st = fs.statSync(buildId);
    const ageH = (Date.now() - st.mtimeMs) / 3_600_000;
    details.push(`.next/BUILD_ID ${fs.readFileSync(buildId, "utf8").trim()} built ${st.mtime.toISOString()} (${ageH.toFixed(1)} h ago)`);
    if (ageH > 24) { status = worst(status, "WARN"); details.push("WARN build older than 24 h"); }
    let head = "";
    try { head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch {}
    if (head !== sha) { status = worst(status, "WARN"); details.push(`WARN working-tree HEAD ${head.slice(0, 7)} != checked commit ${short}: the .next build may not be of this commit`); }
    if (fs.existsSync(marker)) {
      try { const m = JSON.parse(fs.readFileSync(marker, "utf8")); details.push(`sparko-build.json: kind=${m.kind} demoDate=${m.demoDate} builtAt=${m.builtAt}`); if (m.kind !== "real" || m.demoDate) { status = "FAIL"; details.push("FAIL build marker is not a real (non-demo) build"); } } catch { status = worst(status, "WARN"); details.push("WARN sparko-build.json unreadable"); }
    } else { status = worst(status, "WARN"); details.push("WARN no .next/sparko-build.json"); }

    // Flag inventory from the source at the commit.
    const pub = new Set(), srv = new Set();
    for (const l of (spawnSync("git", ["grep", "-ohE", "NEXT_PUBLIC_SPARKO_[A-Z0-9_]+", sha, "--", "src", "next.config.ts", "next.config.mjs", "next.config.js"], { encoding: "utf8" }).stdout || "").split("\n")) if (l) pub.add(l.replace(/^.*:/, ""));
    for (const l of (spawnSync("git", ["grep", "-ohE", "\\b(CHAT_V2_[A-Z_]+|SPARKO_[A-Z_]+)\\b", sha, "--", "src"], { encoding: "utf8" }).stdout || "").split("\n")) if (l && !l.includes("NEXT_PUBLIC")) srv.add(l.replace(/^.*:/, ""));
    const setPub = [...pub].filter((n) => process.env[n] !== undefined);
    details.push(`NEXT_PUBLIC_SPARKO_* in source (${pub.size}): ${[...pub].sort().join(", ")}`);
    details.push(`NEXT_PUBLIC_SPARKO_* SET in this process env: ${setPub.length ? setPub.map((n) => `${n}=${process.env[n]}`).join(", ") : "none"}`);
    if (setPub.length) { status = worst(status, "WARN"); details.push("WARN a NEXT_PUBLIC flag is set locally: verify on the Vercel build logs / project env what production builds with."); }
    details.push(`server flags in source (names only, set/unset in this process): ${[...srv].sort().map((n) => `${n}:${process.env[n] === undefined ? "unset" : "set"}`).join(" ")}`);
    // Look for leftover (non-inlined) references in the client bundle.
    let leftover = 0, scanned = 0;
    const chunks = path.join(".next", "static", "chunks");
    if (fs.existsSync(chunks)) {
      for (const f of fs.readdirSync(chunks)) {
        if (!f.endsWith(".js")) continue;
        scanned++;
        const t = fs.readFileSync(path.join(chunks, f), "utf8");
        if (/NEXT_PUBLIC_SPARKO_/.test(t)) leftover++;
      }
    }
    details.push(`client chunks scanned: ${scanned}; chunks still containing a NEXT_PUBLIC_SPARKO_ name: ${leftover} (informational: leftover names are usually comments or dynamic lookups, not proof of a value)`);
    details.push("LIMIT: NEXT_PUBLIC_* values are inlined as literals and cannot be read back reliably from the bundle; server flags are read at runtime from the Vercel env.");
    details.push("Expected production defaults: store finder OFF, personalization OFF, CHAT_V2_PIPELINE unset (legacy), demo store features OFF.");
    details.push("Confirm on Vercel (dashboard Env + build log); this check only reports the local process env.");
    status = worst(status, "WARN");
    add("f", "Compiled flags", status, "build marker/age checked; flag values must be verified on Vercel (build-time env cannot be recovered)", details);
  }
}

// ------------------------------------------------------------------ f2. release flags (S9 A3-01, Lead 3)
// .next/sparko-build.json records the effective flag booleans of the build (scripts/release/flags.mjs). A release
// build with personalization, Chat V2 Core (CHAT_V2_PIPELINE=core) or any demo flag ON fails; so does the same flag
// set in the env this gate runs in. The Vercel project env is still the source of truth for server flags.
checkReleaseFlagsStep();
function checkReleaseFlagsStep() {
  if (SKIP_BUILD) {
    const r = evaluateFlags(resolveFlags(process.env), "process env");
    const fail = r.status === "FAIL";
    add("f2", "Release flags", fail ? "FAIL" : "SKIP", `build marker skipped (--skip-build-checks): not verified; process env ${fail ? "has a forbidden flag ON" : "checked"}`,
      r.details.filter((d) => !d.startsWith("ok")));
    return;
  }
  const markerPath = path.join(".next", "sparko-build.json");
  const buildId = path.join(".next", "BUILD_ID");
  let marker = null;
  let markerStale = false;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (fs.existsSync(buildId)) markerStale = fs.statSync(markerPath).mtimeMs + 1000 < fs.statSync(buildId).mtimeMs;
  } catch { marker = null; }
  const r = checkReleaseFlags({ marker, markerStale, env: process.env });
  const on = marker?.flags?.values ? Object.entries(marker.flags.values).filter(([, v]) => v === true).map(([k]) => k) : [];
  add("f2", "Release flags", r.status,
    marker?.flags ? `build marker flags on: ${on.length ? on.join(", ") : "none"}; personalization/Core/demo must be off` : "build marker has no flag record",
    r.details);
}

// ------------------------------------------------------------------------ g. dataset manifest hash
{
  const details = [];
  let status = "PASS";
  try {
    const ptr = JSON.parse(git("show", `${sha}:datasets/current.json`));
    const ver = ptr.current;
    const manifest = JSON.parse(git("show", `${sha}:datasets/${ver}/manifest.json`));
    const sha256 = (b) => createHash("sha256").update(b).digest("hex");
    const files = Object.keys(manifest.files).sort();
    const lines = [];
    for (const f of files) {
      const h = sha256(gitBuf("show", `${sha}:datasets/${ver}/${f}`));
      lines.push(`${f}:${h}`);
      if (h !== manifest.files[f].sha256) { status = "FAIL"; details.push(`FAIL ${ver}/${f} hash differs from the manifest`); }
    }
    const digest = sha256(lines.join("\n"));
    const expectedVer = `${ver.split("-")[0]}-${digest.slice(0, 12)}`;
    if (expectedVer !== ver) { status = "FAIL"; details.push(`FAIL version ${ver} != recomputed ${expectedVer}`); }
    let srcDrift = 0;
    for (const f of files) {
      try { if (sha256(gitBuf("show", `${sha}:src/data/${f}`)) !== manifest.files[f].sha256) { srcDrift++; details.push(`FAIL src/data/${f} differs from datasets/${ver}`); } } catch { srcDrift++; details.push(`FAIL src/data/${f} missing at ${short}`); }
    }
    if (srcDrift) status = "FAIL";
    details.unshift(`dataset ${ver}: ${files.length} files hashed from the commit's blobs (raw bytes), digest ${digest.slice(0, 12)}, pointer previous=${ptr.previous}`);
    details.push("Verifies: manifest file hashes, version = date + first 12 hex of sha256 over sorted name:sha lines, src/data copies == datasets/<version>. It does NOT prove the data is semantically right: run `npm run validate:data` (flag --validate-data runs it here).");
    if (flag("--validate-data")) {
      const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "validate:data"], { encoding: "utf8", shell: process.platform === "win32" });
      details.push(`npm run validate:data: exit ${r.status}`);
      if (r.status !== 0) status = "FAIL";
    }
    add("g", "Dataset integrity", status, `${ver} ${status === "PASS" ? "manifest and src/data match" : "MISMATCH"}`, cap(details, 20));
  } catch (e) {
    add("g", "Dataset integrity", "FAIL", `cannot verify dataset: ${String(e.message).split("\n")[0]}`);
  }
}

// ------------------------------------------------------------------------------- h. bundle budget
if (SKIP_BUILD) {
  add("h", "Bundle budget", "SKIP", "skipped (--skip-build-checks): not verified");
} else if (!fs.existsSync(path.join(".next", "BUILD_ID"))) {
  add("h", "Bundle budget", "FAIL", "no .next build to measure");
} else {
  const r = spawnSync(process.execPath, ["scripts/perf/bundle-budget.mjs", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch {}
  const out = (r.stdout || r.stderr || "").trim().split("\n");
  add("h", "Bundle budget", r.status === 0 ? "PASS" : "FAIL", `bundle-budget exit ${r.status}${parsed?.ok !== undefined ? ` ok=${parsed.ok}` : ""}`,
    parsed ? cap(JSON.stringify(parsed, null, 1).split("\n"), 40) : cap(out, 20));
}

// ------------------------------------------------------------------- i. cached static assets in place
// /catalog/* and /products/* are served `private, max-age=86400, stale-while-revalidate=604800` (next.config.ts). A file
// replaced under the same path can therefore show the old bytes for ~1 day (+1 SWR view) to a reviewer who saw it
// before. New datasets use new week-suffixed paths; an in-place modification is the risky case.
{
  const text = ancestorBase ? git("diff", "--name-status", "--no-renames", `${BASE}..${sha}`, "--", "public/products", "public/catalog") : "";
  const modified = inPlaceAssetChanges(text);
  add("i", "Cached assets modified in place", !ancestorBase ? "SKIP" : modified.length ? "WARN" : "PASS",
    ancestorBase ? `${modified.length} file(s) under public/products or public/catalog modified at the same path` : "skipped (no ancestor base)",
    modified.length
      ? [...cap(modified.map((f) => `WARN ${f}`), 15), "Browsers that cached these may show the old image for up to ~1 day: publish under a new path (e.g. new week suffix) instead."]
      : []);
}

// ------------------------------------------------------------- j. test servers blank the paid API key
// S8 cost-control: no Playwright project, e2e runner or QA/perf script may start a Next server that can reach a paid
// provider. Every launch under scripts/, tests/ and playwright*.ts must force ANTHROPIC_API_KEY and SPARKO_PAID_API to "",
// and scripts/e2e/run.mjs must pass its blanked env to the build and every Playwright run. Read from the commit, not the tree.
{
  const details = [];
  let status = "PASS";
  const SELF = "tests/unit/e2e-key-guard.test.ts"; // synthetic launch strings on purpose
  const cand = (spawnSync("git", ["grep", "-lE", "next|npm (run )?(dev|start)", sha, "--", "scripts", "tests", "playwright*.ts"], { encoding: "utf8" }).stdout || "")
    .split("\n").filter(Boolean).map((l) => l.replace(/^[^:]+:/, "")).filter((f) => /\.(?:[cm]?[jt]s)$/.test(f) && f !== SELF);
  const launchers = [];
  for (const f of cand) {
    const r = keyBlankingProblems(git("show", `${sha}:${f}`));
    if (r.launches) launchers.push(f);
    for (const p of r.problems) { status = "FAIL"; details.push(`FAIL ${f}: ${p}`); }
  }
  if (!launchers.includes("playwright.config.ts")) { status = "FAIL"; details.push("FAIL playwright.config.ts starts no Next server any more: the guard is blind, update it"); }
  let runner = "";
  try { runner = git("show", `${sha}:scripts/e2e/run.mjs`); } catch { status = "FAIL"; details.push("FAIL scripts/e2e/run.mjs missing"); }
  if (runner) for (const p of e2eRunnerEnvProblems(runner)) { status = "FAIL"; details.push(`FAIL scripts/e2e/run.mjs: ${p}`); }
  details.unshift(`server launchers checked: ${launchers.join(", ") || "none"}`);
  add("j", "Test servers blank the paid API key", status, `${launchers.length} launcher file(s), ${details.length - 1} problem(s)`, cap(details, 20));
}

// ------------------------------------------------------- k. kept TS files never import .vercelignore'd files
// next build type-checks every uploaded **/*.ts|tsx|mts; one importing an excluded file fails only on Vercel
// (2026-12-09: scripts/perf/chat-route-latency.ts and scripts/qa/screens-provision.ts -> tests/e2e/auth-credentials).
{
  const details = [];
  let status = "PASS";
  const tracked = new Set(treeAll.map((f) => f.path));
  const keptTs = treeAll.map((f) => f.path).filter((p) => TYPECHECKED_RE.test(p) && !p.startsWith("node_modules/") && !isIgnored(p, ignoreRules));
  let paths = { "@/*": ["./src/*"] };
  try {
    const parsed = tsconfigPaths(git("show", `${sha}:tsconfig.json`));
    if (parsed) paths = parsed;
    else { status = "FAIL"; details.push("FAIL tsconfig.json cannot be parsed: path aliases unknown"); }
  } catch { details.push("tsconfig.json missing at this commit: assuming paths { \"@/*\": [\"./src/*\"] }"); }
  // One git process for all blobs: `git cat-file --batch` prints "<oid> blob <size>\n<bytes>\n" per request.
  const out = execFileSync("git", ["cat-file", "--batch"], { input: keptTs.map((p) => `${sha}:${p}`).join("\n") + "\n", maxBuffer: 512 * 1024 * 1024 });
  const sources = new Map();
  let pos = 0;
  for (const p of keptTs) {
    const nl = out.indexOf(10, pos);
    const header = out.subarray(pos, nl).toString("utf8");
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!m) { status = "FAIL"; details.push(`FAIL cannot read ${p} (${header})`); pos = nl + 1; continue; }
    const size = Number(m[1]);
    sources.set(p, out.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    pos = nl + 1 + size + 1;
  }
  const problems = ignoredImportProblems(sources, tracked, ignoreRules, paths);
  for (const p of problems) { status = "FAIL"; details.push(`FAIL ${p.from} imports "${p.spec}" -> ${p.target} (excluded by .vercelignore)`); }
  if (problems.length) details.push("Fix: also exclude the importing file in .vercelignore (if dev-only), or stop excluding the imported file.");
  add("k", "Uploaded TS never imports a .vercelignore'd file", status,
    `${sources.size} kept type-checked files scanned; ${problems.length} import(s) of excluded files`, cap(details, 20));
}

// ------------------------------------------------------------ l. ROLLBACK.md names the release base (S9 A5-05)
{
  let text = null;
  try { text = git("show", `${sha}:docs/release/ROLLBACK.md`); } catch {}
  let baseSha = null;
  try { baseSha = git("rev-parse", "--verify", `${BASE}^{commit}`).trim(); } catch {}
  const problems = rollbackDocProblems(text, { baseSha, baseName: BASE });
  const status = worst(...problems.map((p) => p.level));
  add("l", "ROLLBACK.md names the release base", status,
    `base ${BASE}${baseSha ? ` (${baseSha.slice(0, 7)})` : ""}: ${problems.length ? `${problems.length} problem(s)` : "named"}`,
    problems.map((p) => `${p.level} ${p.msg}`));
}

// ------------------------------------------------- r/s/t. S9 Lead 4 data checks (scripts/release/data-checks.mjs)
runDataChecks();
function runDataChecks() {
  const sha256 = (b) => createHash("sha256").update(b).digest("hex");
  const blob = (p) => git("show", `${sha}:${p}`);
  // r. A4-01 retention review date (U-01). Unset -> WARN; passed -> FAIL. Never affects runtime behaviour.
  let retainedIds = [];
  try {
    const text = blob("src/config/catalogRetention.ts");
    const cfg = parseRetentionConfig(text);
    const ids = /retainedCatalogIds:\s*\[([^\]]*)\]/.exec(text);
    retainedIds = ids ? [...ids[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
    const r = retentionReviewCheck(cfg, ljubljanaToday());
    add("r", "Catalog retention review date", r.status, r.summary, r.details);
  } catch (e) {
    add("r", "Catalog retention review date", "FAIL", `cannot read retention config: ${String(e.message).split("\n")[0]}`);
  }
  // s. A4-04/A4-05 canonical source PDF hashes (published copies); absent PDFs are skipped, never fetched.
  try {
    const record = JSON.parse(blob("datasets/source-pdfs.json"));
    const tracked = new Set(treeAll.map((f) => f.path));
    const hashOf = (p) => (tracked.has(p) ? sha256(gitBuf("show", `${sha}:${p}`)) : null);
    const manifestPdf = {};
    try {
      const ver = JSON.parse(blob("datasets/current.json")).current;
      for (const c of JSON.parse(blob(`datasets/${ver}/manifest.json`)).catalogs ?? []) manifestPdf[c.id] = c.sourcePdfSha256 ?? null;
    } catch {}
    const r = sourcePdfCheck(record, retainedIds, hashOf, manifestPdf);
    add("s", "Canonical source PDF hashes", r.status, r.summary, cap(r.details, 20));
  } catch (e) {
    add("s", "Canonical source PDF hashes", "FAIL", `cannot read datasets/source-pdfs.json: ${String(e.message).split("\n")[0]}`);
  }
  // t. A4-03 the build marker names the dataset this commit points to.
  if (SKIP_BUILD) {
    add("t", "Build marker dataset", "SKIP", "skipped (--skip-build-checks): not verified");
  } else {
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(path.join(".next", "sparko-build.json"), "utf8")); } catch {}
    let currentId = null;
    try { currentId = JSON.parse(blob("datasets/current.json")).current; } catch {}
    const r = markerDatasetCheck(marker, currentId);
    add("t", "Build marker dataset", r.status, r.summary, r.details);
  }
}

// ------------------------------------------------------------------------------------------ output
const line = summaryLine(short, results);
if (JSON_OUT) {
  console.log(JSON.stringify({ commit: sha, base: BASE, baseSource: BASE_SOURCE, results, summary: line }, null, 2));
} else {
  for (const r of results) {
    console.log(`[${r.status}] ${r.id}. ${r.title}: ${r.summary}`);
    for (const d of r.details) console.log(`      ${d}`);
  }
  console.log(line);
}
process.exit(checkExitCode(results, STRICT));
