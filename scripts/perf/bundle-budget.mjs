// Bundle budget (S7 R4 #2). Run after `npm run build`: node scripts/perf/bundle-budget.mjs [--json] [--url http://localhost:3206]
// Checks, on the production build in .next/:
//  1. no client chunk in .next/static is larger than 300 KB raw;
//  2. the client JS of `/` and `/skrbnik` (root main files + the route's chunks from its client reference manifest) is
//     <= 250 KB gzip;
//  3. src/data/historical.json is absent from .next/static (its unique `note` string is searched for);
//  3b. src/data/catalog.json is absent from .next/static (8 sampled offer ids; >= 3 in one file = embedded);
//  4. with --url (a running `next start`): no catalog data is fetchable without a session (catalog page image, PDF,
//     product image and every client chunk that embeds catalog.json / historical.json, all requested without cookies).
// Exit code 1 when any check fails. Prints one line per check (or JSON with --json).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const NEXT = ".next";
const KB = 1024;
const CHUNK_RAW_MAX = 300 * KB;
const ROUTE_GZIP_MAX = 250 * KB;
const args = process.argv.slice(2);
const asJson = args.includes("--json");
const urlArg = args.includes("--url") ? args[args.indexOf("--url") + 1] : null;

if (!existsSync(path.join(NEXT, "build-manifest.json"))) {
  console.error("no production build in .next (run `npm run build` first)");
  process.exit(2);
}

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const staticFiles = walk(path.join(NEXT, "static")).filter((f) => f.endsWith(".js"));
const results = [];
const check = (name, ok, detail) => results.push({ name, ok, ...detail });

// 1. chunk raw size
const chunks = staticFiles.map((f) => ({ file: path.relative(NEXT, f).replaceAll("\\", "/"), raw: statSync(f).size })).sort((a, b) => b.raw - a.raw);
const over = chunks.filter((c) => c.raw > CHUNK_RAW_MAX);
check("chunk raw <= 300 KB", over.length === 0, { largest: chunks.slice(0, 3), over: over.map((c) => c.file) });

// 2. route gzip
const buildManifest = JSON.parse(readFileSync(path.join(NEXT, "build-manifest.json"), "utf8"));
const rootMain = buildManifest.rootMainFiles ?? [];
function routeChunks(manifestPath) {
  const src = readFileSync(manifestPath, "utf8");
  const files = new Set(rootMain);
  for (const m of src.matchAll(/p0\+"([^"]+\.js)"/g)) files.add(`static/chunks/${m[1]}`);
  for (const m of src.matchAll(/"static\/chunks\/([^"]+\.js)"/g)) files.add(`static/chunks/${m[1]}`);
  return [...files].filter((f) => existsSync(path.join(NEXT, f)));
}
const gz = (f) => gzipSync(readFileSync(path.join(NEXT, f)), { level: 9 }).length;
for (const [route, manifest] of [
  ["/", path.join(NEXT, "server/app/(app)/page_client-reference-manifest.js")],
  ["/skrbnik", path.join(NEXT, "server/app/skrbnik/page_client-reference-manifest.js")],
]) {
  if (!existsSync(manifest)) {
    check(`${route} client JS <= 250 KB gzip`, false, { error: `missing ${manifest}` });
    continue;
  }
  const files = routeChunks(manifest);
  const total = files.reduce((s, f) => s + gz(f), 0);
  check(`${route} client JS <= 250 KB gzip`, total <= ROUTE_GZIP_MAX, { gzipKB: Math.round(total / KB), files: files.length });
}

// 3. historical.json absent
const historicalNote = JSON.parse(readFileSync("src/data/historical.json", "utf8")).note;
const marker = historicalNote.slice(0, 60);
const withHistorical = staticFiles.filter((f) => readFileSync(f, "utf8").includes(marker)).map((f) => path.relative(NEXT, f).replaceAll("\\", "/"));
check("historical.json absent from .next/static", withHistorical.length === 0, { found: withHistorical });

// 3b. catalog.json absent (S8): the catalog is served by the authenticated /api/catalog only. A client chunk that
// embeds catalog.json (e.g. a client component importing @/data) would ship every offer to every visitor, including
// logged-out ones. Sample 8 offer ids spread over the array; a file containing >= 3 of them embeds the dataset
// (one or two ids hard-coded in a component would not trip this).
const catalogOffers = JSON.parse(readFileSync("src/data/catalog.json", "utf8")).offers;
const sampleIds = Array.from({ length: 8 }, (_, i) => catalogOffers[Math.floor((i * (catalogOffers.length - 1)) / 7)].id);
const withCatalog = staticFiles
  .filter((f) => {
    const s = readFileSync(f, "utf8");
    return sampleIds.filter((id) => s.includes(id)).length >= 3;
  })
  .map((f) => path.relative(NEXT, f).replaceAll("\\", "/"));
check("catalog.json absent from .next/static", withCatalog.length === 0, { sampled: sampleIds.length, found: withCatalog });

// 4. no catalog data without a session
if (urlArg) {
  const catalog = JSON.parse(readFileSync("src/data/catalog.json", "utf8"));
  const c0 = catalog.catalogs[0];
  const firstOfferId = catalog.offers[0].id;
  const dataChunks = staticFiles
    .filter((f) => {
      const s = readFileSync(f, "utf8");
      return s.includes(marker) || s.includes(firstOfferId);
    })
    .map((f) => "/_next/" + path.relative(NEXT, f).replaceAll("\\", "/"));
  const probes = [c0.pages[0].image.src, c0.pdfUrl, catalog.products[0].image.src, "/api/catalog", ...dataChunks];
  const leaked = [];
  for (const p of probes) {
    const res = await fetch(new URL(p, urlArg), { redirect: "manual" });
    if (res.status === 200) leaked.push(p);
  }
  check("no catalog data without a session", leaked.length === 0, { probes: probes.length, leaked });
}

if (asJson) console.log(JSON.stringify(results, null, 2));
else for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  ${JSON.stringify({ ...r, name: undefined, ok: undefined })}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
