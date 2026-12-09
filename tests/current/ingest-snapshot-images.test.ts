/**
 * `ingest snapshot-images` (S7 D7): the only sanctioned way to version an image migration. On a temp copy of the
 * repository data, starting from the grandfathered sprint 6 version:
 * - an image-only change of src/data (product image metadata + placement geometry whose tap box is the unchanged
 *   bbox) becomes a new version with an `image-snapshot` audit entry and a `snapshot-images` history line;
 * - a price change, a product name change, a moved tap box, or a missing image asset is refused with a diff summary,
 *   and nothing is written;
 * - it needs --yes and --by;
 * - `rollback` restores the previous bytes exactly, and `publish <snapshot>` re-applies it.
 * S8: a new version needs image-quality metadata on every product, so the migration also marks the untouched sprint 6
 * images needs_review; a partial migration that leaves products without it is refused (last test).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditStatus, readAuditLog, releaseAuditStatus } from "../../scripts/ingest/lib/audit";
import { drift, listVersions, readPointer, readVersionTexts } from "../../scripts/ingest/lib/dataset";
import { webpHeader } from "../../scripts/ingest/lib/fsutil";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { health, publish, readHistory, releaseRefusals, rollback, snapshotImages, syncSrcData } from "../../scripts/ingest/lib/release";
import { makeRoot, removeRoot, REPO } from "./helpers/ingestRoot";

const T = 300_000;
const BASE = "20261207-f4075a9704df";
const BY = "snapshot test";
let root: string;
let extra: string; // asset root for the new images (searched before the repository's public/, read-only)
let baseBytes: Record<string, Buffer>;
let baseCatalog: string;
let snap: string;

type Rec = Record<string, unknown> & { id: string };
type Cat = { products: (Rec & { image: Record<string, unknown> })[]; placements: (Rec & { bbox: unknown; geometry?: unknown })[]; offers: (Rec & { priceCents: number })[] };

const srcBytes = () => Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "src", "data", f))]));
const writeCatalog = (c: Cat) => fs.writeFileSync(path.join(root, "src", "data", "catalog.json"), JSON.stringify(c));
const resetSrc = () => {
  for (const f of DATA_FILES) fs.writeFileSync(path.join(root, "src", "data", f), baseBytes[f]);
};
const assetRoots = () => [extra, path.join(REPO, "public")];
const opts = (x: Parameters<typeof snapshotImages>[1] = {}) => ({ today: "2026-12-09", assetRoots: assetRoots(), ...x });

/** Moves 3 products to a v2 image (under a path no real asset uses) (320 px + a 160 px variant) and adds geometry (tap = bbox) to 2 placements. */
function imageChange(opts: { writeAssets?: boolean } = {}): Cat {
  const c = JSON.parse(baseCatalog) as Cat;
  for (const p of c.products.slice(0, 3)) {
    const v = (w: number) => ({ src: `/products/v2-snaptest/${p.id}/${w}.webp`, width: w, height: w });
    p.image = { ...v(320), variants: [v(160), v(320)], quality: "acceptable_source" };
    if (opts.writeAssets !== false)
      for (const w of [160, 320]) {
        const f = path.join(extra, "products", "v2-snaptest", p.id, `${w}.webp`);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, webpHeader(w, w));
      }
  }
  // S8: every product of a new version needs a quality state; the sprint 6 images were never reviewed, so the rest of
  // the migration marks them needs_review (as the S7 migration did with every product it did not accept)
  for (const p of c.products.slice(3)) if (!p.image.quality) p.image = { ...p.image, quality: "needs_review" };
  for (const pl of c.placements.slice(0, 2)) pl.geometry = { visual: pl.bbox, tap: pl.bbox, highlight: pl.bbox };
  return c;
}
/** Products of the base, and the image fields the migration changes: 3 x (src, width, height, variants, quality) + 2
 *  geometries + the quality of every other product. */
const nProducts = () => (JSON.parse(baseCatalog) as Cat).products.length;
const fieldsChanged = () => 3 * 5 + 2 + (nProducts() - 3);

beforeAll(() => {
  root = makeRoot("snapimg");
  extra = path.join(root, "extra-assets");
  // start from the grandfathered sprint 6 version whatever the committed pointer names (a later snapshot is rolled back)
  if (readPointer(root)!.current !== BASE) expect(rollback(root, { to: BASE, yes: true, by: BY, reason: "test starts from the sprint 6 base", acceptImageRegressions: true }).refused).toEqual([]);
  else syncSrcData(root, BASE); // the working tree's src/data may carry an unversioned image migration
  expect(drift(root, BASE)).toEqual([]);
  baseBytes = srcBytes();
  baseCatalog = baseBytes["catalog.json"].toString("utf8");
}, T);
afterAll(() => removeRoot(root));

describe("ingest snapshot-images", () => {
  it("refuses an unchanged src/data", () => {
    const r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.done).toBe(false);
    expect(r.refused.join("\n")).toMatch(/nothing to snapshot/);
  }, T);

  it("refuses a price change (and a product name change, and a moved tap box) with a diff summary; nothing is written", () => {
    const versions = listVersions(root);
    const hist = readHistory(root).length;
    const c = imageChange();
    c.offers[0].priceCents += 10;
    writeCatalog(c);
    let r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.done).toBe(false);
    expect(r.proof?.ok).toBe(false);
    expect(r.refused.join("\n")).toMatch(new RegExp(`offers\\[0\\]\\.priceCents: ${c.offers[0].priceCents - 10} -> ${c.offers[0].priceCents}`));
    expect(r.refused.join("\n")).toMatch(/catalog\.json offers: 1/);

    const n = imageChange();
    n.products[5].name = `${n.products[5].name} X`;
    writeCatalog(n);
    r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.refused.join("\n")).toMatch(/products\[\]\.name: 1/);

    const g = imageChange();
    g.placements[0].geometry = { visual: g.placements[0].bbox, tap: { x: 0, y: 0, width: 0.1, height: 0.1 }, highlight: g.placements[0].bbox };
    writeCatalog(g);
    r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.refused.join("\n")).toMatch(/geometry\.tap .* is not the unchanged bbox/);

    expect(listVersions(root)).toEqual(versions);
    expect(readPointer(root)!.current).toBe(BASE);
    expect(readHistory(root)).toHaveLength(hist);
    resetSrc();
  }, T);

  it("refuses a missing image asset", () => {
    fs.rmSync(extra, { recursive: true, force: true });
    writeCatalog(imageChange({ writeAssets: false }));
    const r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.done).toBe(false);
    expect(r.proof?.ok).toBe(true);
    expect(r.assets?.problems).toHaveLength(9); // 3 products x (src + 2 variants), each reference checked
    expect(r.refused.join("\n")).toMatch(/9 referenced product image\(s\) missing or wrong: .*\/products\/v2-snaptest\//);
    expect(readPointer(root)!.current).toBe(BASE);
    resetSrc();
  }, T);

  it("needs --yes (plan only) and --by", () => {
    writeCatalog(imageChange());
    const plan = snapshotImages(root, opts());
    expect(plan).toMatchObject({ done: false, refused: [] });
    expect(plan.version).toMatch(/^20261209-[0-9a-f]{12}$/);
    expect(listVersions(root)).not.toContain(plan.version);
    const noBy = snapshotImages(root, opts({ yes: true }));
    expect(noBy.done).toBe(false);
    expect(noBy.refused.join("\n")).toMatch(/--by <name> is required/);
    expect(listVersions(root)).not.toContain(plan.version);
    expect(readPointer(root)!.current).toBe(BASE);
  }, T);

  it("accepts an image-only change: new version, image-snapshot audit entry, history line, pointer moved", () => {
    const hist = readHistory(root).length;
    const r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.refused).toEqual([]);
    expect(r.done).toBe(true);
    snap = r.version!;
    expect(r.proof).toMatchObject({ ok: true, productsChanged: nProducts(), placementGeometry: 2 });
    expect(r.proof!.byField).toMatchObject({ "image.src": 3, "image.width": 3, "image.height": 3, "image.variants": 3, "image.quality": nProducts(), "placement.geometry": 2 });
    expect(r.proof!.imageFieldsChanged).toBe(fieldsChanged());
    expect(readPointer(root)).toMatchObject({ current: snap, previous: BASE, publishedBy: BY });
    expect(drift(root, snap)).toEqual([]);
    expect(releaseRefusals(root, snap)).toEqual([]);
    const log = readAuditLog(root, snap);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ type: "image-snapshot", version: snap, base: BASE, by: BY, imageFieldsChanged: fieldsChanged() });
    expect((log[0] as { note: string }).note).toMatch(new RegExp(`^image-only snapshot, no offer data changed, ${fieldsChanged()} image fields changed`));
    expect(releaseAuditStatus(root, snap)).toMatchObject({ state: "image_only", baseState: "legacy" });
    expect(auditStatus(root, BASE)).toEqual({ state: "legacy", marker: "legacy-import" });
    const h = readHistory(root);
    expect(h).toHaveLength(hist + 1);
    expect(h.at(-1)).toMatchObject({ action: "snapshot-images", from: BASE, to: snap, by: BY, audit: { state: "image_only", base: BASE } });
    expect(health(root).ok).toBe(true);
    // re-running is a no-op refusal (src/data is the snapshot now)
    expect(snapshotImages(root, opts({ yes: true, by: BY })).refused.join("\n")).toMatch(/nothing to snapshot/);
  }, T);

  it("rollback restores the previous bytes exactly; publish re-applies the snapshot", () => {
    const hist = readHistory(root).length;
    const snapBytes = srcBytes();
    const rb = rollback(root, { yes: true, by: BY, reason: "round trip", acceptImageRegressions: true });
    expect(rb.refused).toEqual([]);
    expect(readPointer(root)).toMatchObject({ current: BASE, previous: snap });
    const after = srcBytes();
    for (const f of DATA_FILES) expect(after[f].equals(baseBytes[f]), f).toBe(true);

    // the snapshot is publishable over its own base only
    expect(auditStatus(root, snap)).toMatchObject({ state: "image_only" });
    const re = publish(root, snap, { yes: true, by: BY });
    expect(re.refused).toEqual([]);
    expect(re.done).toBe(true);
    expect(re.offers).toMatchObject({ added: 0, removed: 0, changed: 0 });
    expect(readPointer(root)).toMatchObject({ current: snap, previous: BASE });
    const again = srcBytes();
    const texts = readVersionTexts(root, snap);
    for (const f of DATA_FILES) {
      expect(again[f].equals(snapBytes[f]), f).toBe(true);
      expect(again[f].toString("utf8")).toBe(texts[f]);
    }
    expect(readHistory(root).slice(hist).map((e) => e.action)).toEqual(["rollback", "publish"]);
    expect(readHistory(root).at(-1)!.audit).toMatchObject({ state: "image_only", base: BASE });
    expect(health(root).ok).toBe(true);
  }, T);

  it("S8: a migration that leaves products without image-quality metadata is refused (visual validation)", () => {
    const c = imageChange();
    delete (c.products[4].image as Record<string, unknown>).quality;
    writeCatalog(c);
    const r = snapshotImages(root, opts({ yes: true, by: BY }));
    expect(r.done).toBe(false);
    expect(r.refused.join("\n")).toMatch(/image_metadata/);
    expect(readPointer(root)!.current).toBe(snap);
    syncSrcData(root, snap);
  }, T);

  it("a snapshot whose files no longer prove image-only is not a release", () => {
    const f = path.join(root, "datasets", "audit", snap, "log.jsonl");
    const entry = JSON.parse(fs.readFileSync(f, "utf8").trim());
    fs.appendFileSync(f, JSON.stringify({ ...entry, filesSha256: "0".repeat(64) }) + "\n");
    expect(releaseAuditStatus(root, snap)).toMatchObject({ state: "stale" });
    expect(releaseRefusals(root, snap).join("\n")).toMatch(/not the bytes the image-only snapshot recorded/);
  }, T);
});
