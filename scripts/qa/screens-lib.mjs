// Pure helpers for scripts/qa/screens.mjs (no I/O, no browser): arg parsing, key normalization, report building.

export const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 }, // iPhone-like
  { name: "360x740", width: 360, height: 740 }, // small Android
  { name: "820x1180", width: 820, height: 1180 }, // tablet portrait
  { name: "1180x820", width: 1180, height: 820 }, // tablet landscape
];
export const SCREENS = ["home", "letak", "chat", "moj-katalog-empty", "moj-katalog-items", "product-sheet"];

/** Explicit alias table: screen name used in flat (Lead 1 visual-guard) file names -> canonical screen name. */
export const SCREEN_ALIASES = {
  domov: "home",
  home: "home",
  letak: "letak",
  chat: "chat",
  "moj-katalog-empty": "moj-katalog-empty",
  "moj-katalog-saved": "moj-katalog-items",
  "moj-katalog-items": "moj-katalog-items",
  "product-sheet": "product-sheet",
};

const FLAT = /^(?:mobile|desktop)-[a-z]+-(\d+x\d+)-(.+)\.png$/;
const VP = /^\d+x\d+$/;

/** "mobile-phone-390x844-domov.png" -> "390x844/home"; unknown screen names keep their own name. null if not a flat name. */
export function flatNameToKey(file) {
  const m = FLAT.exec(file);
  if (!m) return null;
  return `${m[1]}/${SCREEN_ALIASES[m[2]] ?? m[2]}`;
}

/** "<WxH>/<screen>.png" (forward slashes) -> "<WxH>/<screen>" with aliases applied; null if it does not match. */
export function nestedPathToKey(rel) {
  const parts = rel.split(/[\\/]/);
  if (parts.length !== 2 || !VP.test(parts[0]) || !parts[1].endsWith(".png")) return null;
  const s = parts[1].slice(0, -4);
  return `${parts[0]}/${SCREEN_ALIASES[s] ?? s}`;
}

/** Maps relative file paths (nested or flat layout, mixed allowed) to { key: relPath }. Non-PNG/unknown files are ignored. */
export function indexFiles(relPaths) {
  const out = {};
  for (const rel of relPaths) {
    const key = nestedPathToKey(rel) ?? (rel.includes("/") || rel.includes("\\") ? null : flatNameToKey(rel));
    if (key) out[key] = rel;
  }
  return out;
}

/** Minimal flag parser: `--k v`, `--k=v`, bare `--flag` -> true; positionals collected in `_`. */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

/**
 * entries: [{ key, baseline?: {w,h}, candidate?: {w,h}, changed?, total? }]. Verdicts:
 *  MISSING (in baseline only), EXTRA (candidate only, informational), SIZE (dimensions differ, fails),
 *  CHANGED (ratio > threshold), PASS (ratio <= threshold).
 */
export function buildReport(entries, threshold = 0.001) {
  const rows = entries
    .map((e) => {
      let verdict;
      let ratio = 0;
      if (e.baseline && !e.candidate) verdict = "MISSING";
      else if (!e.baseline && e.candidate) verdict = "EXTRA";
      else if (e.baseline.w !== e.candidate.w || e.baseline.h !== e.candidate.h) verdict = "SIZE";
      else {
        ratio = e.total ? e.changed / e.total : 0;
        verdict = ratio > threshold ? "CHANGED" : "PASS";
      }
      const dim = (d) => (d ? `${d.w}x${d.h}` : "-");
      const size = e.baseline && e.candidate && verdict !== "SIZE" ? dim(e.baseline) : `${dim(e.baseline)} vs ${dim(e.candidate)}`;
      return { key: e.key, size, changed: e.changed ?? 0, total: e.total ?? 0, ratio, verdict, diff: e.diff ?? null };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const summary = { threshold, total: rows.length, pass: count("PASS"), changed: count("CHANGED"), missing: count("MISSING"), size: count("SIZE"), extra: count("EXTRA") };
  const ok = summary.changed + summary.missing + summary.size === 0;
  return { summary, ok, rows };
}

export function reportMarkdown(report, baselineDir, candidateDir) {
  const s = report.summary;
  const lines = [
    "# Screenshot comparison",
    "",
    `baseline: \`${baselineDir}\``,
    `candidate: \`${candidateDir}\``,
    `threshold: ${s.threshold} (changed pixel ratio) | result: **${report.ok ? "OK" : "FAIL"}** (pass ${s.pass}, changed ${s.changed}, missing ${s.missing}, size ${s.size}, extra ${s.extra})`,
    "",
    "| key | size | changed px | ratio | verdict |",
    "|---|---|---:|---:|---|",
    ...report.rows.map((r) => `| ${r.key} | ${r.size} | ${r.changed} | ${r.ratio.toFixed(6)} | ${r.verdict} |`),
    "",
  ];
  return lines.join("\n");
}
