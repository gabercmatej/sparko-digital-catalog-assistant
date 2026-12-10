// S9 Lead 4 release checks (catalogs / data). Pure functions; release-check.mjs feeds them commit blobs and prints the
// result. Each returns { status: "PASS" | "WARN" | "FAIL", summary, details: string[] }.

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in Ljubljana (the shop's time zone), YYYY-MM-DD. */
export function ljubljanaToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

// ------------------------------------------------------------------------------- A4-03 build marker dataset id
/**
 * The build marker (.next/sparko-build.json, parsed) must name the dataset that datasets/current.json at the checked
 * commit points to. `marker` null = no marker file.
 */
export function markerDatasetCheck(marker, currentId) {
  if (!marker) return { status: "WARN", summary: "no .next/sparko-build.json", details: [] };
  const id = marker.dataset?.id ?? null;
  if (!id) {
    return { status: "WARN", summary: "build marker has no dataset id (built before S9 A4-03, or datasets/current.json unreadable at build)",
      details: marker.datasetError ? [`build-marker error: ${marker.datasetError}`] : [] };
  }
  if (id !== currentId) {
    return { status: "FAIL", summary: `build serves dataset ${id}, commit points to ${currentId}`,
      details: ["FAIL the .next build was made from another dataset than datasets/current.json at this commit: rebuild"] };
  }
  return { status: "PASS", summary: `build marker dataset ${id} == datasets/current.json`, details: marker.dataset.manifestSha256 ? [`manifest sha256 ${marker.dataset.manifestSha256}`] : [] };
}

// ------------------------------------------------------------------------------- A4-01 retention review date
/**
 * Reads `enabled` and `reviewBy` from the text of src/config/catalogRetention.ts. `reviewBy` is `undefined` when the field
 * is missing, `null` when explicitly unset, else the string as written.
 */
export function parseRetentionConfig(raw) {
  // Doc comments mention `enabled: false`; read only code.
  const text = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const enabled = /\benabled:\s*(true|false)\b/.exec(text);
  const review = /\breviewBy:\s*(null|"([^"]*)")/.exec(text);
  return {
    enabled: enabled ? enabled[1] === "true" : undefined,
    reviewBy: review ? (review[1] === "null" ? null : review[2]) : undefined,
  };
}

/**
 * U-01: the temporary retention policy needs an agreed end date. Unset -> WARN (loud). Past (today > reviewBy) -> FAIL.
 * Within `soonDays` -> WARN. Policy disabled in config -> PASS (nothing retained). Runtime behaviour never depends on this.
 */
export function retentionReviewCheck(cfg, today, soonDays = 7) {
  if (cfg.enabled === undefined) return { status: "FAIL", summary: "cannot read `enabled` from src/config/catalogRetention.ts", details: [] };
  if (cfg.reviewBy === undefined) return { status: "FAIL", summary: "src/config/catalogRetention.ts has no `reviewBy` field", details: [] };
  if (!cfg.enabled) return { status: "PASS", summary: `retention disabled in config (reviewBy ${cfg.reviewBy ?? "unset"})`, details: [] };
  if (cfg.reviewBy === null) {
    return { status: "WARN", summary: "retention is ON with NO review date (reviewBy unset): expired catalog prices stay priced indefinitely",
      details: ["WARN decision U-01 / A4-02: agree a retention end date with the client and set `reviewBy` (YYYY-MM-DD) in src/config/catalogRetention.ts."] };
  }
  if (!ISO_DATE.test(cfg.reviewBy) || Number.isNaN(Date.parse(`${cfg.reviewBy}T00:00:00Z`))) {
    return { status: "FAIL", summary: `reviewBy "${cfg.reviewBy}" is not a YYYY-MM-DD date`, details: [] };
  }
  if (today > cfg.reviewBy) {
    return { status: "FAIL", summary: `retention review date ${cfg.reviewBy} has passed (today ${today})`,
      details: ["FAIL turn retention off (enabled: false) or agree and set a new reviewBy before releasing."] };
  }
  const days = Math.round((Date.parse(`${cfg.reviewBy}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (days <= soonDays) return { status: "WARN", summary: `retention review date ${cfg.reviewBy} is in ${days} day(s)`, details: [] };
  return { status: "PASS", summary: `retention review date ${cfg.reviewBy} (${days} days left)`, details: [] };
}

// ------------------------------------------------------------------------------- A4-04 / A4-05 source PDF hashes
/**
 * datasets/source-pdfs.json records the sha256 of each user-facing catalog's canonical source PDF (the published copy
 * public/catalog/<id>/katalog.pdf). Every retained (user-facing) id needs a well-formed hash (FAIL otherwise). For each
 * recorded catalog, `hashOf(path)` returns the sha256 of that file at the commit, or null when the file is not there
 * (SKIP, not a failure). A differing hash is a FAIL. `manifestPdf` maps catalog id -> manifest sourcePdfSha256 (informational).
 */
export function sourcePdfCheck(record, retainedIds, hashOf, manifestPdf = {}) {
  const details = [];
  let status = "PASS";
  if (!record || typeof record.catalogs !== "object" || record.catalogs === null) {
    return { status: "FAIL", summary: "datasets/source-pdfs.json missing or unreadable", details: [] };
  }
  let verified = 0, skipped = 0;
  for (const id of retainedIds) {
    if (!record.catalogs[id]) { status = "FAIL"; details.push(`FAIL user-facing catalog ${id} has no recorded source PDF hash`); }
  }
  for (const [id, entry] of Object.entries(record.catalogs)) {
    if (!entry || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? "") || typeof entry.path !== "string") {
      status = "FAIL"; details.push(`FAIL ${id}: record needs { path, sha256 (64 hex) }`); continue;
    }
    const h = hashOf(entry.path);
    if (h === null) { skipped++; details.push(`SKIP ${id}: ${entry.path} not present`); continue; }
    if (h !== entry.sha256) { status = "FAIL"; details.push(`FAIL ${id}: ${entry.path} sha256 ${h.slice(0, 12)}... != recorded ${entry.sha256.slice(0, 12)}...`); continue; }
    verified++;
    const m = manifestPdf[id];
    if (m && m !== entry.sha256) { status = "FAIL"; details.push(`FAIL ${id}: dataset manifest sourcePdfSha256 differs from the recorded hash`); }
    else if (m === null) details.push(`note ${id}: dataset manifest sourcePdfSha256 is null (filled from this record at the next publish)`);
  }
  return { status, summary: `${verified} source PDF(s) verified, ${skipped} skipped (absent), ${retainedIds.length} user-facing id(s) required`, details };
}
