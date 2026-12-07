#!/usr/bin/env node
/**
 * S7 R4 #3: a second, narrower width of every leaflet page image so phones do not download the 1400 px page.
 * Writes public/catalog/<id>/pages-800/page-NN.webp (800 px wide, WebP q72) for each catalog listed in
 * src/config/pageVariants.ts. The 1400 px originals are untouched. Idempotent; prints the bytes added.
 *
 *   node scripts/perf/page-variants.mjs           # generate missing variants
 *   node scripts/perf/page-variants.mjs --force   # regenerate all
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const ROOT = process.cwd();
const WIDTH = 800;
const QUALITY = 72;
const force = process.argv.includes("--force");

const cfg = fs.readFileSync(path.join(ROOT, "src/config/pageVariants.ts"), "utf8");
const ids = [...cfg.matchAll(/^\s+"([a-z0-9-]+)",$/gm)].map((m) => m[1]);
if (ids.length === 0) throw new Error("no catalog ids found in src/config/pageVariants.ts");

let added = 0;
let files = 0;
for (const id of ids) {
  const src = path.join(ROOT, "public/catalog", id, "pages");
  const out = path.join(ROOT, "public/catalog", id, `pages-${WIDTH}`);
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(src).filter((n) => n.endsWith(".webp")).sort()) {
    const dst = path.join(out, f);
    if (!force && fs.existsSync(dst)) continue;
    await sharp(path.join(src, f)).resize({ width: WIDTH }).webp({ quality: QUALITY }).toFile(dst);
    added += fs.statSync(dst).size;
    files++;
  }
}
console.log(`page variants: ${files} files written, ${(added / 1e6).toFixed(1)} MB added (${ids.join(", ")})`);
