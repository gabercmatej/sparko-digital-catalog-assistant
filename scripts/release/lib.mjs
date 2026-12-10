// Pure helpers of scripts/release/release-check.mjs (no git, no fs, no network): importable by vitest.
// The only import is the TypeScript scanner (already a devDependency) for the import-closure check (k).
import ts from "typescript";
// Secret scanning never returns or prints the matched secret: findings carry only a redacted snippet.

// ------------------------------------------------------------------------------------------ redaction
/** Keeps at most 2 leading characters of a secret: "sk******(41)". Never returns the full value. */
export function redact(value) {
  const v = String(value);
  if (v.length <= 4) return "****";
  return `${v.slice(0, 2)}${"*".repeat(6)}(${v.length})`;
}

export function shannonEntropy(s) {
  if (!s) return 0;
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// --------------------------------------------------------------------------------------- secret rules
/**
 * Known FAKE values used by test fixtures (tests/e2e/auth-credentials.ts, tests/support/*). Matches are ignored
 * (exact value), so a real secret pasted next to them is still caught.
 */
export const KNOWN_FAKE_VALUES = new Set([
  "fake-token",
  "e2e-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",
]);

const PLACEHOLDER_RE = /^(?:<.*>|\$\{?.*|%.*%|\.{3}|x{3,}|\*{3,}|your[-_ ].*|change[-_ ]?me.*|redacted.*|placeholder.*|example.*|dummy.*|todo.*|process\.env.*|env\.|null|undefined|true|false)$/i;

/** Test-fixture paths: assignment-style findings there are WARN (fake credentials by design); provider-prefix keys stay FAIL. */
export function isTestFixturePath(file) {
  return /^(?:tests\/|evals\/browser\/|playwright\/|scripts\/e2e\/)/.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
}

/** Bulk data trees: assignment-style rules are skipped (provider-prefix rules still apply). */
export function isBulkDataPath(file) {
  return /^(?:datasets|src\/data|public)\//.test(file);
}

const SECRET_ENV_NAMES = [
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_TOKEN",
  "KV_REST_API_READ_ONLY_TOKEN",
  "SPARKO_AUTH_SECRET",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "VERCEL_TOKEN",
  "VERCEL_OIDC_TOKEN",
];

/** Rules: `kind` "prefix" = a provider-specific shape (always FAIL); "assign" = value assigned to a secret-looking name (WARN in test fixtures). */
export const SECRET_RULES = [
  { id: "anthropic-key", kind: "prefix", re: /sk-ant-[A-Za-z0-9_-]{20,}/g, group: 0 },
  { id: "openai-key", kind: "prefix", re: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g, group: 0, mixed: true },
  { id: "vercel-token", kind: "prefix", re: /\bvc[pikra]_[A-Za-z0-9]{20,}/g, group: 0 },
  { id: "github-token", kind: "prefix", re: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/g, group: 0 },
  { id: "aws-access-key", kind: "prefix", re: /\bAKIA[0-9A-Z]{16}\b/g, group: 0 },
  { id: "slack-token", kind: "prefix", re: /\bxox[baprs]-[A-Za-z0-9-]{20,}/g, group: 0 },
  { id: "private-key", kind: "prefix", re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g, group: 0 },
  { id: "redis-url-credentials", kind: "prefix", re: /\brediss?:\/\/[^\s:@/"'`<>]+:([^\s@/"'`<>]{3,})@/g, group: 1 },
  {
    id: "named-secret-env",
    kind: "assign",
    // `KEY= NEXT=1 cmd` is an empty (blanked) shell value: whitespace after an unquoted `=` ends the value.
    re: new RegExp(`\\b(?:${SECRET_ENV_NAMES.join("|")})\\b["']?\\s*(?:=\\s*["'\`]|=|:\\s*["'\`]?)([A-Za-z0-9+/=_.:-]{8,})`, "g"),
    group: 1,
  },
  {
    id: "high-entropy-assignment",
    kind: "assign",
    re: /\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*["']?\s*[=:]\s*["'`]([A-Za-z0-9+/=_-]{32,})["'`]/gi,
    group: 1,
    minEntropy: 3.5,
  },
];

const MAX_SCAN_LINE = 20_000;

/**
 * Scans one added line. Returns [{ rule, kind, severity, snippet }] where snippet is the line with every matched secret
 * replaced by its redaction (never contains a secret). severity: FAIL | WARN.
 */
export function scanLine(text, file = "") {
  const findings = [];
  const long = text.length > MAX_SCAN_LINE;
  for (const rule of SECRET_RULES) {
    if (long && rule.kind !== "prefix") continue;
    if (rule.kind === "assign" && isBulkDataPath(file)) continue; // dataset JSON has "key"/"identityKey" slugs, not credentials
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text))) {
      const value = m[rule.group] ?? m[0];
      if (m[0].length === 0) rule.re.lastIndex++;
      if (KNOWN_FAKE_VALUES.has(value)) continue;
      if (PLACEHOLDER_RE.test(value)) continue;
      if (rule.id === "redis-url-credentials" && /^(?:pass(?:word)?|secret|token|x+|\*+|<.*>|\$.*)$/i.test(value)) continue;
      if (rule.kind === "assign" && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(value) && /^[A-Z][A-Z0-9_]*$/.test(value)) continue; // reference to a constant, not a value
      if (rule.id === "named-secret-env" && value.length < 12 && !/\d/.test(value)) continue; // a plain word is not a token
      if (rule.mixed && !(/[0-9]/.test(value) && /[A-Z]/.test(value) && /[a-z]/.test(value))) continue; // slugs are not keys
      if (rule.minEntropy && (shannonEntropy(value) < rule.minEntropy || new Set(value).size < 8)) continue;
      let severity = "FAIL";
      if (rule.kind === "assign" && isTestFixturePath(file)) severity = "WARN";
      findings.push({ rule: rule.id, kind: rule.kind, severity, snippet: snippetFor(text, m, value) });
    }
  }
  return dedupe(findings);
}

function snippetFor(text, m, value) {
  const start = m.index + m[0].lastIndexOf(value);
  const redacted = text.slice(0, start) + redact(value) + text.slice(start + value.length);
  const from = Math.max(0, start - 30);
  const out = redacted.slice(from, start + 30).replace(/\s+/g, " ");
  // Defence in depth: the output must never contain the full secret.
  return value.length >= 8 && out.includes(value) ? "[snippet withheld]" : out;
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((f) => (seen.has(f.rule + f.snippet) ? false : (seen.add(f.rule + f.snippet), true)));
}

/** Added file paths that must never be committed: .secrets/, .env* except .env.example, *.pem, credential files. */
export function forbiddenPathReason(p) {
  const norm = p.replace(/\\/g, "/");
  const base = norm.split("/").pop() ?? "";
  if (/(^|\/)\.secrets(\/|$)/.test(norm)) return ".secrets/ path";
  if (/^\.env(\..*)?$/.test(base) && base !== ".env.example") return `env file ${base}`;
  if (/\.pem$/i.test(base)) return "private key file (.pem)";
  if (/(^|\/)sparko-credentials-.*\.txt$/.test(norm)) return "provisioning credentials file";
  return null;
}

// ------------------------------------------------------------------------------------------ git diff
/** Parses `git diff -U0` text into added lines: [{ file, line, text }]. Binary files and deletions are skipped. */
export function parseDiffAdded(diff) {
  const out = [];
  let file = null;
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      file = p === "/dev/null" ? null : p.replace(/^b\//, "").replace(/^"|"$/g, "");
    } else if (raw.startsWith("@@")) {
      const m = /\+(\d+)(?:,(\d+))?/.exec(raw);
      line = m ? Number(m[1]) : 0;
    } else if (file && raw.startsWith("+") && !raw.startsWith("+++")) {
      out.push({ file, line, text: raw.slice(1).replace(/\r$/, "") });
      line++;
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------ dev artifacts
/** Expected data trees: WARN with a total instead of FAIL. */
export const EXPECTED_DATA_RE = /^public\/(?:catalog|products|home|brand)\//;
export const DEV_ARTIFACT_RULES = [
  { re: /(^|\/)\.next\//, why: ".next build output" },
  { re: /(^|\/)node_modules\//, why: "node_modules" },
  { re: /(^|\/)test-results\//, why: "Playwright test-results" },
  { re: /(^|\/)playwright-report\//, why: "Playwright report" },
  { re: /\.log$/i, why: "log file" },
  { re: /(^|\/)\.tmp\//, why: ".tmp scratch dir" },
  { re: /^work\//, why: "work/ scratch dir" },
  { re: /(^|\/)handover\//, why: "handover/ evidence dir" },
  { re: /\.zip$/i, why: "zip archive" },
  { re: /\.(?:trace|webm)$/i, why: "trace / video recording" },
  { re: /\.(?:png|jpe?g)$/i, why: "screenshot-like image outside expected dirs", screenshotOnly: true },
];

/** Returns the reason a path is a dev artifact, or null. Images under public/, docs/, assets/, src/ are expected. */
export function devArtifactReason(p) {
  const norm = p.replace(/\\/g, "/");
  for (const r of DEV_ARTIFACT_RULES) {
    if (!r.re.test(norm)) continue;
    if (r.screenshotOnly) {
      if (EXPECTED_DATA_RE.test(norm) || /^(?:public|docs|assets|tests\/fixtures|src)\//.test(norm)) continue;
      if (!/(screenshot|screen-shot|snap|capture)/i.test(norm)) continue;
    }
    return r.why;
  }
  return null;
}

// ----------------------------------------------------------------------------------------- holdout
// Built from parts so this file itself never matches its own markers.
export const HOLDOUT_DIR_MARKER = new RegExp("sparko-" + "holdout", "i");
export const HOLDOUT_V7_MARKER = new RegExp("hold" + "out[-_ ./]?v?[7-9]\\b|hold" + "out[-_ ]?v[1-9]\\d+", "i");
export const HOLDOUT_PATH_RE = new RegExp("hold" + "out", "i");

// ----------------------------------------------------------------------------------- .vercelignore
/**
 * Minimal gitignore-style matcher covering what .vercelignore uses: comments, blank lines, `!` negation, leading `/`
 * (anchored to the root), trailing `/` (directory only), `*` and `?` globs (no `/`), `**`, and unanchored names that
 * match at any depth. Directory matches exclude everything below (like gitignore).
 */
export function parseIgnore(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    const dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/") || line.includes("/");
    line = line.replace(/^\//, "");
    rules.push({ negate, dirOnly, anchored, re: new RegExp("^" + globToRegExp(line) + "$"), source: raw });
  }
  return rules;
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return re;
}

/** True when `filePath` (posix, repo-relative) is excluded by the rules (last matching rule wins; parent directories count). */
export function isIgnored(filePath, rules) {
  const parts = filePath.split("/");
  let ignored = false;
  for (const rule of rules) {
    let hit = false;
    for (let n = 1; n <= parts.length && !hit; n++) {
      const isFile = n === parts.length;
      if (rule.dirOnly && isFile) continue;
      const candidate = parts.slice(0, n).join("/");
      hit = rule.anchored ? rule.re.test(candidate) : rule.re.test(parts[n - 1]) || rule.re.test(candidate);
    }
    if (hit) ignored = !rule.negate;
  }
  return ignored;
}

// --------------------------------------------------------------------- .vercelignore import closure (k)
// Vercel uploads tracked files minus .vercelignore, and `next build` type-checks every **/*.ts|tsx|mts in tsconfig
// `include`. A kept TS file that imports (relative or tsconfig path alias, type-only included) a file that .vercelignore
// removes therefore breaks the production build while every local build passes. Imports of npm packages are ignored.
// Import extraction uses the TypeScript scanner (ts.preProcessFile: skips comments and strings, sees `import type`,
// `export ... from`, `import("x")`, `require("x")`, `import x = require("x")`, leading `/// <reference path>`).

/** Files `next build` type-checks (tsconfig include **\/*.ts, **\/*.tsx, **\/*.mts; .d.ts and .cts too). */
export const TYPECHECKED_RE = /\.(?:ts|tsx|mts|cts)$/;

/** Module specifiers a TS/TSX source imports, type-only and dynamic imports included. */
export function importSpecifiers(text) {
  const info = ts.preProcessFile(text, true, true);
  return [
    ...info.importedFiles.map((f) => ({ spec: f.fileName, reference: false })),
    ...info.referencedFiles.map((f) => ({ spec: f.fileName, reference: true })),
  ];
}

function posixJoin(dir, rel) {
  const out = dir ? dir.split("/") : [];
  for (const seg of rel.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join("/");
}

const EXTS = [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const JS_TO_TS = { ".js": [".ts", ".tsx", ".d.ts"], ".jsx": [".tsx"], ".mjs": [".mts", ".d.mts"], ".cjs": [".cts", ".d.cts"] };

/** Repo-relative candidate paths for a resolved base (no extension probing beyond what TS bundler resolution does). */
function candidatesFor(base) {
  const c = [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => `${base}/index${e}`)];
  const m = /(\.(?:js|jsx|mjs|cjs))$/.exec(base);
  if (m) for (const e of JS_TO_TS[m[1]]) c.push(base.slice(0, -m[1].length) + e);
  return c;
}

/**
 * Resolves `spec` imported from `fromFile` to a tracked repo path, or null for npm packages / unresolvable specifiers.
 * `paths` is tsconfig compilerOptions.paths with `./`-relative targets (e.g. { "@/*": ["./src/*"] }); no baseUrl.
 */
export function resolveImport(fromFile, spec, tracked, paths = {}, reference = false) {
  const dir = fromFile.includes("/") ? fromFile.slice(0, fromFile.lastIndexOf("/")) : "";
  const bases = [];
  if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === ".." || (reference && !spec.startsWith("/"))) {
    bases.push(posixJoin(dir, spec));
  } else {
    for (const [pattern, targets] of Object.entries(paths)) {
      const star = pattern.indexOf("*");
      let captured = null;
      if (star < 0) { if (spec === pattern) captured = ""; }
      else {
        const pre = pattern.slice(0, star), post = pattern.slice(star + 1);
        if (spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post)) captured = spec.slice(pre.length, spec.length - post.length);
      }
      if (captured === null) continue;
      for (const t of targets) bases.push(posixJoin("", t.replace("*", captured)));
    }
  }
  for (const base of bases) {
    if (base === null) continue;
    for (const c of candidatesFor(base)) if (tracked.has(c)) return c;
  }
  return null;
}

/**
 * Kept (uploaded) TS files that import a tracked file .vercelignore removes. `sources` is a Map path -> text of the
 * kept type-checked files; `tracked` a Set of all tracked paths; `rules` from parseIgnore. Returns
 * [{ from, spec, target }] sorted by file.
 */
export function ignoredImportProblems(sources, tracked, rules, paths = {}) {
  const out = [];
  for (const [from, text] of sources) {
    if (!TYPECHECKED_RE.test(from) || isIgnored(from, rules)) continue;
    for (const { spec, reference } of importSpecifiers(text)) {
      const target = resolveImport(from, spec, tracked, paths, reference);
      if (target && isIgnored(target, rules)) out.push({ from, spec, target });
    }
  }
  return out.sort((a, b) => a.from.localeCompare(b.from) || a.spec.localeCompare(b.spec));
}

/** tsconfig compilerOptions.paths from tsconfig.json text (JSON with optional comments / trailing commas). */
export function tsconfigPaths(text) {
  const cfg = ts.parseConfigFileTextToJson("tsconfig.json", text);
  if (cfg.error || !cfg.config) return null;
  return cfg.config.compilerOptions?.paths ?? {};
}

// ------------------------------------------------------------------------------------------ helpers
export function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/** Parses `git ls-tree -r -l` lines: "<mode> blob <sha> <size>\t<path>" -> { path, size }. */
export function parseLsTree(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/.exec(line);
    if (m) out.push({ path: m[2].replace(/^"|"$/g, ""), size: Number(m[1]) });
  }
  return out;
}

/** Compact result summary line. S9 A5-03: a skipped check is SKIP, never PASS; any skip makes the verdict INCOMPLETE. */
export function summaryLine(sha, results) {
  const fail = results.filter((r) => r.status === "FAIL").length;
  const warn = results.filter((r) => r.status === "WARN").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  const verdict = fail ? "FAIL" : skip ? "INCOMPLETE" : "PASS";
  return `RELEASE-CHECK ${sha} ${verdict} (${fail} fail, ${warn} warn${skip ? `, ${skip} skip` : ""})`;
}

/**
 * Paths modified in place (status M) under public/products/ or public/catalog/, from `git diff --name-status --no-renames`.
 * Added (A) and deleted (D) files are not cache-masking risks: a new path is never in a browser cache.
 */
export function inPlaceAssetChanges(nameStatusText) {
  const out = [];
  for (const line of String(nameStatusText).split("\n")) {
    const m = /^M\t(.+)$/.exec(line.trim());
    if (m && /^public\/(?:products|catalog)\//.test(m[1])) out.push(m[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------- paid-API key blanking (j)
// A test/QA server must never reach a paid provider: every launch of a Next server from scripts/ or tests/ (and the
// Playwright config) must force ANTHROPIC_API_KEY and SPARKO_PAID_API to "". An empty string in process.env survives
// .env loading (@next/env only fills keys that are undefined), so "" is an effective block.
const LAUNCH_RE = /\bnext\s+(?:start|dev)\b|["'`]next["'`]\s*,\s*\[?\s*["'`](?:start|dev)["'`]|next\/dist\/bin\/next["'`]\s*,\s*["'`](?:start|dev)["'`]|\bnpm\s+(?:run\s+)?(?:dev|start)\b/;
const BLANK = (k) => new RegExp(String.raw`\b${k}\s*:\s*(?:""|''|${"``"})`, "g");
const NONBLANK = (k) => new RegExp(String.raw`\b${k}\s*:\s*(?!""|''|${"``"})[^\s,}]`);

/** Code lines only: drops whole-line comments and ` // ...` trailing comments (a URL's `://` is kept). */
function codeLines(text) {
  return String(text).split(/\r?\n/).map((l) => l.replace(/\s\/\/\s.*$/, "")).filter((l) => !/^\s*(?:\/\/|\/\*|\*)/.test(l));
}

/**
 * Problems with paid-key blanking in one file's text. A file that launches N Next servers (next start/dev, npm run
 * dev/start, node_modules/next/dist/bin/next start) must contain at least N `ANTHROPIC_API_KEY: ""` and N
 * `SPARKO_PAID_API: ""` entries and no non-empty assignment of either. Returns { launches, problems[] }.
 */
export function keyBlankingProblems(text) {
  const code = codeLines(text);
  const launches = code.filter((l) => LAUNCH_RE.test(l)).length;
  const problems = [];
  if (!launches) return { launches, problems }; // unit tests that set fake keys to exercise gates start no server
  const joined = code.join("\n");
  for (const k of ["ANTHROPIC_API_KEY", "SPARKO_PAID_API"]) {
    if (NONBLANK(k).test(joined)) problems.push(`${k} is assigned a non-empty value`);
    const blanks = (joined.match(BLANK(k)) || []).length;
    if (launches && blanks < launches) problems.push(`${launches} server launch(es) but ${blanks} \`${k}: ""\``);
  }
  return { launches, problems };
}

/**
 * scripts/e2e/run.mjs: its `base` env must force both keys to "" and every run(...) call must pass `base` or `{ ...base, ...}`
 * (playwright.config.ts then blanks them again for `next start`).
 */
export function e2eRunnerEnvProblems(text) {
  const code = codeLines(text).join("\n");
  const problems = [];
  const base = /const\s+base\s*=\s*\{([^}]*)\}/.exec(code);
  if (!base) problems.push("no `const base = { ...process.env, ... }` env object");
  else for (const k of ["ANTHROPIC_API_KEY", "SPARKO_PAID_API"]) if (!BLANK(k).test(base[1])) problems.push(`base env does not force ${k}: ""`);
  const calls = [...code.matchAll(/(?<![\w.])run\(([^;]*?)\)\s*(?:!==|===|;|\))/g)].filter((m) => !/^\s*cmd\b/.test(m[1]));
  for (const m of calls) {
    const arg2 = m[1].replace(/^`[^`]*`(?:\.trim\(\))?|^"[^"]*"|^'[^']*'/, "").replace(/^\s*,\s*/, "");
    if (!/^(?:base\b|\{\s*\.\.\.base\b)/.test(arg2)) problems.push(`run(...) without the blanked base env: run(${m[1].slice(0, 60)})`);
  }
  if (!calls.length) problems.push("no run(...) calls found (runner layout changed: update the guard)");
  return problems;
}

// ------------------------------------------------------------------------------ S9 Lead 5 (A5-03)

/** Release tags: s<sprint>-<name> (s9-hotfix, s8-m2, ...). Release candidates (-rcN) were never deployed as such. */
export const RELEASE_TAG_RE = /^s\d+-(?!rc\d)[a-z0-9][a-z0-9-]*$/i;
/** Historical default before release tags existed (S6 live commit). */
export const LEGACY_BASE = "41f5bd0";

/**
 * The release base for a commit: the newest release tag that is an ancestor of the commit but does not point AT it
 * (a release must be compared with the previous release, not with itself). `refs` are lines of
 * `git for-each-ref --merged <sha> --sort=-creatordate --format="%(refname:short) %(objectname) %(*objectname)" refs/tags`
 * (newest first; `%(*objectname)` is the commit of an annotated tag). Falls back to LEGACY_BASE when no tag qualifies.
 */
export function pickReleaseBase(refs, sha) {
  for (const line of refs) {
    const [name, obj, peeled] = String(line).trim().split(/\s+/);
    if (!name || !RELEASE_TAG_RE.test(name)) continue;
    const commit = peeled || obj;
    if (sha && commit && (commit === sha || sha.startsWith(commit) || commit.startsWith(sha))) continue;
    return { base: name, source: "tag" };
  }
  return { base: LEGACY_BASE, source: "fallback" };
}

/** Exit code for release-check: FAIL always fails; with --strict (used by release:gate) a SKIP fails too. */
export function checkExitCode(results, strict = false) {
  if (results.some((r) => r.status === "FAIL")) return 1;
  if (strict && results.some((r) => r.status === "SKIP")) return 1;
  return 0;
}

// ------------------------------------------------------------------------------ S9 Lead 5 (A5-05)

/**
 * l. docs/release/ROLLBACK.md must name the release base (the production the release replaces, i.e. the rollback
 * target), so the runbook cannot silently point at an older deployment. FAIL when the 7-char base sha is missing;
 * WARN when the base was given as a tag name and that name is missing.
 */
export function rollbackDocProblems(text, { baseSha, baseName } = {}) {
  const problems = [];
  if (text == null) return [{ level: "FAIL", msg: "docs/release/ROLLBACK.md missing at this commit" }];
  const short = String(baseSha || "").slice(0, 7);
  if (!/^[0-9a-f]{7}$/i.test(short)) return [{ level: "FAIL", msg: `release base sha unknown (${baseSha})` }];
  if (!new RegExp(String.raw`(^|[^0-9a-z])${short}`, "i").test(text)) problems.push({ level: "FAIL", msg: `ROLLBACK.md does not name the release base ${short}: update the anchors table and the "Release base:" line` });
  if (baseName && !/^[0-9a-f]{7,40}$/i.test(baseName) && !text.includes(baseName)) problems.push({ level: "WARN", msg: `ROLLBACK.md does not name the base tag ${baseName}` });
  return problems;
}
