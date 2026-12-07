#!/usr/bin/env node
// Eval-prompt leak lint: fails when a dev/holdout eval prompt or case id appears verbatim in non-test src/.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_LEN = 12;
export const MIN_ID_LEN = 4;
export const BASELINE_SCHEMA = "sparko.eval.leak-baseline/1";
const HAY_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".md", ".txt", ".json"]);
const TEST_RE = /(\.test\.|\.spec\.|(^|\/)__tests__(\/|$))/;

/** NFC, lowercase, collapse whitespace, trim, strip surrounding quotes/punctuation. */
export function normalize(s) {
  let t = String(s).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  t = t.replace(/^[\s"'`“”„‚‘’«».,;:!?()[\]{}-]+/u, "").replace(/[\s"'`“”„‚‘’«».,;:!?()[\]{}-]+$/u, "");
  return t.trim();
}
export function hashKey(s) {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}
const posix = (p) => p.split(path.sep).join("/");

/** Extract {texts, ids} from a parsed case object. */
function collectCase(c, source, out) {
  for (const id of [c?.id, c?.family]) if (typeof id === "string") out.ids.push({ value: id, source });
  for (const t of Array.isArray(c?.turns) ? c.turns : []) {
    if (typeof t?.user === "string") out.prompts.push({ value: t.user, source });
  }
}

export function loadCorpus(root, extraFiles = []) {
  const out = { prompts: [], ids: [] };
  const casesDir = path.join(root, "evals", "cases");
  if (fs.existsSync(casesDir)) {
    for (const f of fs.readdirSync(casesDir).filter((n) => n.endsWith(".json")).sort()) {
      const j = JSON.parse(fs.readFileSync(path.join(casesDir, f), "utf8"));
      const source = f === "holdout.json" ? "holdout-v6 (consumed)" : `evals/cases/${f}`;
      for (const c of Array.isArray(j) ? j : j.cases ?? []) collectCase(c, source, out);
    }
  }
  const v2Dir = path.join(root, "evals", "v2", "cases");
  if (fs.existsSync(v2Dir)) {
    for (const f of fs.readdirSync(v2Dir).filter((n) => n.endsWith(".cases.jsonl")).sort()) {
      const source = `evals/v2/cases/${f}`;
      for (const line of fs.readFileSync(path.join(v2Dir, f), "utf8").split(/\r?\n/)) {
        if (line.trim()) collectCase(JSON.parse(line), source, out);
      }
    }
  }
  const extraCounts = [];
  for (const file of extraFiles) {
    const before = out.prompts.length;
    const raw = fs.readFileSync(file, "utf8");
    const source = `extra:${path.basename(file)}`;
    if (file.endsWith(".jsonl")) {
      for (const line of raw.split(/\r?\n/)) if (line.trim()) collectCase(JSON.parse(line), source, out);
    } else {
      const j = JSON.parse(raw);
      for (const c of Array.isArray(j) ? j : j.cases ?? []) collectCase(c, source, out);
    }
    extraCounts.push({ file: path.basename(file), prompts: out.prompts.length - before });
  }
  return { ...out, extraCounts };
}

export function listHaystackFiles(root) {
  const srcDir = path.join(root, "src");
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      const rel = posix(path.relative(root, full));
      if (e.isDirectory()) {
        if (rel === "src/data" || e.name === "__tests__" || e.name === "node_modules") continue;
        walk(full);
      } else if (HAY_EXT.has(path.extname(e.name)) && !TEST_RE.test(rel) && !rel.startsWith("src/data/")) {
        files.push({ rel, full });
      }
    }
  };
  if (fs.existsSync(srcDir)) walk(srcDir);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Pure scan. Returns leaks keyed by hash@file. `text` only present for repo corpora (callers decide to print). */
export function scan(root, opts = {}) {
  const extra = opts.extraCorpora ?? [];
  const corpus = loadCorpus(root, extra);
  const distinct = new Map(); // norm -> {sources:Set, extra:boolean}
  for (const p of corpus.prompts) {
    const n = normalize(p.value);
    if (n.length < MIN_LEN) continue;
    const e = distinct.get(n) ?? { sources: new Set(), extra: false, raw: p.value };
    e.sources.add(p.source);
    if (p.source.startsWith("extra:")) e.extra = true;
    distinct.set(n, e);
  }
  const ids = new Map();
  for (const i of corpus.ids) {
    const n = i.value.normalize("NFC").toLowerCase().trim();
    if (n.length < MIN_ID_LEN) continue;
    const e = ids.get(n) ?? { sources: new Set() };
    e.sources.add(i.source);
    ids.set(n, e);
  }
  const leaks = []; // {key,file,kind,sources,text?}
  for (const f of listHaystackFiles(root)) {
    const hay = fs.readFileSync(f.full, "utf8").normalize("NFC").toLowerCase().replace(/\s+/g, " ");
    for (const [n, e] of distinct) {
      if (hay.includes(n)) {
        const onlyExtra = [...e.sources].every((s) => s.startsWith("extra:"));
        leaks.push({ key: `${hashKey(n)}@${f.rel}`, file: f.rel, kind: "prompt", sources: [...e.sources], text: onlyExtra ? undefined : n });
      }
    }
    for (const [id, e] of ids) {
      const re = new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(id)}([^A-Za-z0-9_-]|$)`);
      if (re.test(hay)) leaks.push({ key: `id:${hashKey(id)}@${f.rel}`, file: f.rel, kind: "id", sources: [...e.sources], text: id });
    }
  }
  const byFile = {};
  const bySource = {};
  for (const l of leaks.filter((x) => x.kind === "prompt")) {
    byFile[l.file] = (byFile[l.file] ?? 0) + 1;
  }
  const leakedPromptHashes = new Set(leaks.filter((l) => l.kind === "prompt").map((l) => l.key.split("@")[0]));
  const leakedIdHashes = new Set(leaks.filter((l) => l.kind === "id").map((l) => l.key.split("@")[0]));
  for (const [n, e] of distinct) {
    if (!leakedPromptHashes.has(hashKey(n))) continue;
    for (const s of e.sources) bySource[s] = (bySource[s] ?? 0) + 1;
  }
  const counts = { distinctPrompts: distinct.size, leakedPrompts: leakedPromptHashes.size, leakedIds: leakedIdHashes.size };
  return {
    counts,
    byFile,
    bySource,
    leakedIdFiles: [...new Set(leaks.filter((l) => l.kind === "id").map((l) => l.file))].sort(),
    keys: [...new Set(leaks.map((l) => l.key))].sort(),
    leaks,
    extraCounts: corpus.extraCounts,
  };
}

export function compare(report, baseline) {
  const base = new Set(baseline?.keys ?? []);
  const cur = new Set(report.keys);
  return { newKeys: report.keys.filter((k) => !base.has(k)), resolved: [...base].filter((k) => !cur.has(k)).sort() };
}

export function makeBaseline(report) {
  return { schema: BASELINE_SCHEMA, generatedAt: new Date().toISOString(), counts: report.counts, keys: report.keys };
}

export function readBaseline(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { keys: [] };
}

function main(argv) {
  const args = { root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), corpus: [], show: false, json: false, update: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") args.root = path.resolve(argv[++i]);
    else if (a === "--corpus") args.corpus.push(path.resolve(argv[++i]));
    else if (a === "--show") args.show = true;
    else if (a === "--json") args.json = true;
    else if (a === "--update-baseline") args.update = true;
  }
  const baselineFile = path.join(args.root, "evals", "v2", "leak-baseline.json");
  const report = scan(args.root, { extraCorpora: args.corpus });
  if (args.update) {
    fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
    fs.writeFileSync(baselineFile, JSON.stringify(makeBaseline(report), null, 2) + "\n");
  }
  const { newKeys, resolved } = compare(report, args.update ? makeBaseline(report) : readBaseline(baselineFile));
  const log = (s) => process.stdout.write(s + "\n");
  if (args.json) {
    const clean = { ...report, leaks: report.leaks.map((l) => ({ key: l.key, file: l.file, kind: l.kind, sources: l.sources })), newKeys, resolved };
    log(JSON.stringify(clean, null, 2));
  } else {
    log(`distinct prompts: ${report.counts.distinctPrompts}, leaked prompts: ${report.counts.leakedPrompts}, leaked ids: ${report.counts.leakedIds}`);
    for (const [f, n] of Object.entries(report.byFile).sort()) log(`  file ${f}: ${n}`);
    for (const [s, n] of Object.entries(report.bySource).sort()) log(`  source ${s}: ${n}`);
    for (const x of report.extraCounts) log(`  extra corpus ${x.file}: ${x.prompts} prompts`);
    if (report.leakedIdFiles.length) log(`  ids leaked in: ${report.leakedIdFiles.join(", ")}`);
    log(`resolved (in baseline, now fixed): ${resolved.length}`);
    for (const k of resolved) log(`  - ${k}`);
    log(`NEW leaks: ${newKeys.length}`);
    for (const k of newKeys) {
      const l = report.leaks.find((x) => x.key === k);
      log(`  + ${k}${args.show && l?.text ? `  "${l.text}"` : ""}`);
    }
    if (args.update) log("baseline updated");
  }
  return newKeys.length > 0 && !args.update ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
