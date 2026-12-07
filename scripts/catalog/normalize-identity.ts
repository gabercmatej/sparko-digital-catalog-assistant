/**
 * Applies the CONTRACTS §2 identity rules to the committed dataset (src/data/catalog.json + historical.json):
 *  - display-name corrections (name / brand only; ids never change),
 *  - canonical brand spelling (src/lib/catalog/identity.ts BRAND_CANON),
 *  - identityKey recomputed without page / catalog suffix (identityKeyOf).
 *
 * Edits are surgical string replacements inside each product object, so the Python writer's formatting (e.g. 0.0
 * floats) and every other byte stay untouched. Idempotent: a second run changes nothing.
 *
 *   npx tsx scripts/catalog/normalize-identity.ts           # apply, print a summary
 *   npx tsx scripts/catalog/normalize-identity.ts --check   # exit 1 when the files are not normalised
 *
 * After any Python pipeline rebuild of catalog.json / historical.json, run this and then
 * `npx tsx scripts/catalog/build-knowledge.ts` (the knowledge file carries the identityKey too).
 */
import fs from "node:fs";
import path from "node:path";
import { canonicalBrand, identityKeyOf } from "../../src/lib/catalog/identity";

type P = { id: string; identityKey: string; name: string; brand: string | null; descriptor: string | null; packSize: string };

/** Printed-name corrections by product id (CONTRACTS §2.6). Reason recorded next to each entry. */
export const DISPLAY_CORRECTIONS: Record<string, { name?: string; brand?: string | null; reason: string }> = {
  // R3: the 49/26 leaflet entry repeats the brand inside the name; the same article is "Bonboniera Prestige"
  // (brand Ferrero) in specialitete-2026 and in 43/26.
  "prestige-166g-p18-4926": { name: "Bonboniera Prestige", reason: "brand repeated in name (R3 Prestige naming)" },
  // The quote prints no brand ("Bonboniera Bajadera 300 g ... 6,99"); Bajadera is a Kraš confection and the same
  // leaflet's p40 entry (identical price and window) carries "Kraš". "Kras" (the meat producer) was mis-attributed.
  "bonboniera-bajadera-kras-300g-p18-4926": { brand: "Kraš", reason: "brand mis-attributed (Kras vs Kraš), same article as p40" },
};

export type Change = { id: string; field: "identityKey" | "name" | "brand"; from: string | null; to: string | null };

/** The normalised values for one product. */
export function normalisedFields(p: P): { identityKey: string; name: string; brand: string | null } {
  const fix = DISPLAY_CORRECTIONS[p.id];
  const name = fix?.name ?? p.name;
  const brand = canonicalBrand(fix && "brand" in fix ? fix.brand : p.brand);
  return { name, brand, identityKey: identityKeyOf({ brand, name, descriptor: p.descriptor, packSize: p.packSize }) };
}

/** End index (exclusive) of the JSON object starting at `start` ("{"), string-aware. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  throw new Error("unterminated object");
}

function replaceOnce(span: string, from: string, to: string, where: string): string {
  const first = span.indexOf(from);
  if (first < 0 || span.indexOf(from, first + 1) >= 0) throw new Error(`${where}: expected exactly one ${from}`);
  return span.slice(0, first) + to + span.slice(first + from.length);
}

/** Rewrites one dataset file's text; returns the new text and the changes. */
export function normaliseText(text: string): { text: string; changes: Change[] } {
  const data = JSON.parse(text) as { products: P[] };
  const changes: Change[] = [];
  let out = text;
  for (const p of data.products) {
    const want = normalisedFields(p);
    const diffs: Change[] = [];
    if (want.identityKey !== p.identityKey) diffs.push({ id: p.id, field: "identityKey", from: p.identityKey, to: want.identityKey });
    if (want.name !== p.name) diffs.push({ id: p.id, field: "name", from: p.name, to: want.name });
    if (want.brand !== p.brand) diffs.push({ id: p.id, field: "brand", from: p.brand, to: want.brand });
    if (!diffs.length) continue;
    const head = `{"id":${JSON.stringify(p.id)},`;
    const start = out.indexOf(head);
    if (start < 0 || out.indexOf(head, start + 1) >= 0) throw new Error(`${p.id}: product object not unique in text`);
    const end = objectEnd(out, start);
    let span = out.slice(start, end);
    for (const d of diffs) span = replaceOnce(span, `"${d.field}":${JSON.stringify(d.from)}`, `"${d.field}":${JSON.stringify(d.to)}`, p.id);
    out = out.slice(0, start) + span + out.slice(end);
    changes.push(...diffs);
  }
  // Self-check: the result parses and is exactly the normalised dataset.
  const after = JSON.parse(out) as { products: P[] };
  for (const p of after.products) {
    const w = normalisedFields(p);
    if (w.identityKey !== p.identityKey || w.name !== p.name || w.brand !== p.brand) throw new Error(`${p.id}: not normalised after rewrite`);
  }
  return { text: out, changes };
}

function main() {
  const check = process.argv.includes("--check");
  const dir = path.join(process.cwd(), "src", "data");
  let total = 0;
  for (const f of ["catalog.json", "historical.json"]) {
    const file = path.join(dir, f);
    const before = fs.readFileSync(file, "utf8");
    const { text, changes } = normaliseText(before);
    total += changes.length;
    const by = (k: Change["field"]) => changes.filter((c) => c.field === k).length;
    console.log(`${f}: ${changes.length} change(s) (identityKey ${by("identityKey")}, name ${by("name")}, brand ${by("brand")})`);
    for (const c of changes.filter((x) => x.field !== "identityKey")) console.log(`  ${c.id} ${c.field}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
    if (!check && changes.length) fs.writeFileSync(file, text);
  }
  if (check && total) {
    console.error(`identity: ${total} field(s) not normalised; run npx tsx scripts/catalog/normalize-identity.ts`);
    process.exit(1);
  }
}

if (process.argv[1] && /normalize-identity\.ts$/.test(process.argv[1].replace(/\\/g, "/"))) main();
