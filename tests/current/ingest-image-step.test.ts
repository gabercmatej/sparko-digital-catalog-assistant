/**
 * S8 item 1: the image step of `npm run ingest` (scripts/ingest/assets.py + stageImages + validate + publish).
 * - candidate order embedded -> mask -> page_crop (-> offer_box, never accepted), every candidate recorded with its
 *   source and pixel sha256; no acceptable candidate -> needs_review / missing, never a guessed image
 * - validate refuses a dataset whose live products lack complete image-quality metadata; factual and visual
 *   validation are reported separately
 * - publish needs --yes and a named approver (--by)
 * - scripts/catalog/images/decisions.jsonl survives publish, rollback, re-import of the same source, reprocessing
 *   (resume) and a duplicate import: the file is byte-identical afterwards and every dataset validates against it
 *   (FIXTURE_RUN source: no image step runs there, so these tests prove the log is kept and enforced, not applied)
 * - the image step itself applies the log (PDF source, seeded extractor page cache): first import is needs_review;
 *   after reviewers log a restore / placeholder / unsafe restore, re-running the same command, reprocessing from
 *   extraction, and re-import after a rollback all give exactly the logged result; the same PDF after publish is a
 *   duplicate; a product printed twice is two products and a decision never carries over to the other printing
 * Everything runs on temp copies (makeRoot) and a synthetic PDF; nothing touches the worktree's data or public/.
 * Local tools only (pymupdf, PIL, numpy, cv2): no model, no vision API, no network.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pythonBin } from "../../scripts/ingest/lib/adapters";
import { applyAudit, csvCell, exportAudit, parseCsv } from "../../scripts/ingest/lib/audit";
import { computeVersion, fileHashes, listVersions, parseTexts, readManifest, readPointer, readSrcTexts, readVersionTexts, splitChecks, validateDataset } from "../../scripts/ingest/lib/dataset";
import { decisionsPath, decisionViolation, type ImageDecision, imageFromDecision, loadImageDecisions, restoreRefusal, reviewedPrefix } from "../../scripts/ingest/lib/imageDecisions";
import { webpHeader } from "../../scripts/ingest/lib/fsutil";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { applyStagedImages, imageJobs, runPipeline } from "../../scripts/ingest/lib/pipeline";
import type { ExtractionRecord } from "../../scripts/ingest/lib/records";
import { publish, readHistory, rollback } from "../../scripts/ingest/lib/release";
import { stageProductImages } from "../../scripts/ingest/lib/stage";
import type { Product } from "../../src/lib/types";
import { FIXTURE_RUN, makeRoot, REPO, removeRoot, SPRINT6, TODAY, writeCatalogAssets, writeProductAssets } from "./helpers/ingestRoot";

const T = 300_000;
const HEX64 = /^[0-9a-f]{64}$/;
const roots: string[] = [];
const dirs: string[] = [];
afterAll(() => {
  roots.forEach(removeRoot);
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

const REAL_LOG = decisionsPath(REPO);
/** A temp root with the repository's real, reviewed decision log copied in (makeRoot copies only src/data and datasets). */
function rootWithLog(label: string): string {
  const r = makeRoot(label);
  roots.push(r);
  fs.mkdirSync(path.dirname(decisionsPath(r)), { recursive: true });
  fs.copyFileSync(REAL_LOG, decisionsPath(r));
  return r;
}
const logBytes = (root: string) => fs.readFileSync(decisionsPath(root));
/**
 * Appends one well-formed placeholder decision (the shape recover.py writes) to the TEMP root's copy of the log; the
 * repository log is never touched. The tests below used to look a placeholder up in the live log, which only held
 * while no product had a restore as its latest line (after the image hotfix none has), so each builds its own.
 */
function appendPlaceholder(root: string, productId: string, reason: string): void {
  const sep = logBytes(root).at(-1) === 0x0a ? "" : "\n";
  fs.appendFileSync(
    decisionsPath(root),
    `${sep}${JSON.stringify({ productId, catalogId: "synthetic", decision: "placeholder", producer: "PA", reason, before: { src: `/products/${productId}.webp`, quality: "needs_review" }, at: "2026-12-10T00:00:00Z", pipeline: "2.0.0", tool: "recover/1", reviews: [] })}
`,
  );
}
const restoreOk = (d: ImageDecision) => restoreRefusal(d) === null;
/** Human audit sign-off of `version` (every sampled offer ok), as ingest-r3-verify. */
function signOff(root: string, version: string): void {
  const rows = parseCsv(exportAudit(root, version).csv);
  const header = rows.shift()!;
  const out = [header.join(",")];
  for (const r of rows) {
    const row = Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]));
    row.decision = "ok";
    out.push(header.map((h) => csvCell(row[h])).join(","));
  }
  const f = path.join(root, `audit-${version}.csv`);
  fs.writeFileSync(f, out.join("\r\n") + "\r\n");
  if (!applyAudit(root, version, f, "auditor").passed) throw new Error(`setup: audit of ${version} did not pass`);
}

// ------------------------------------------------------------------ candidate chain (assets.py)
describe("candidate chain: embedded -> mask -> page_crop, each recorded with source and sha256", () => {
  const H_MASK = "b".repeat(64);
  const H_PHOTO = "c".repeat(64);
  let res: ReturnType<typeof stageProductImages>;
  let d: string;

  beforeAll(() => {
    d = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-"));
    dirs.push(d);
    const crops = path.join(d, "crops");
    fs.mkdirSync(crops);
    // a pack on white (concentric coloured discs), a photo with no white border (noise), and a one-page PDF that
    // draws the pack twice: once clean, once with a red block printed over its left half
    const py = spawnSync(
      pythonBin(),
      [
        "-c",
        [
          "import sys,random,pymupdf",
          "from PIL import Image, ImageDraw",
          "d=sys.argv[1]; random.seed(7)",
          "im=Image.new('RGB',(300,300),(255,255,255)); dr=ImageDraw.Draw(im)",
          "for i,r in enumerate(range(110,10,-10)): dr.ellipse((150-r,150-r,150+r,150+r),fill=((40*i)%256,(90+25*i)%256,(200-15*i)%256))",
          "im.save(d+'/pack.png'); im.save(d+'/crops/'+sys.argv[2]+'.png')",
          "ph=Image.new('RGB',(300,300)); ph.putdata([(random.randrange(256),random.randrange(256),random.randrange(256)) for _ in range(300*300)]); ph.save(d+'/crops/'+sys.argv[3]+'.png')",
          "doc=pymupdf.open(); pg=doc.new_page(width=600,height=800)",
          "pg.insert_image(pymupdf.Rect(100,100,300,300),filename=d+'/pack.png')",
          "pg.insert_image(pymupdf.Rect(100,400,300,600),filename=d+'/pack.png')",
          "pg.draw_rect(pymupdf.Rect(100,400,200,600),color=(1,0,0),fill=(1,0,0))",
          // a second page with an INLINE image (BI..ID..EI): pymupdf reports it with xref 0, which Pixmap(doc, 0)
          // refuses with 'bad xref' (seen on spar-4026: 95 of 355 products); a red square on white, drawn at y 100..300
          "pg2=doc.new_page(width=600,height=800)",
          "px=[(200,30,30) if 10<=x<30 and 10<=y<30 else (255,255,255) for y in range(40) for x in range(40)]",
          "ii=b'q 200 0 0 200 100 500 cm BI /W 40 /H 40 /CS /RGB /BPC 8 ID '+bytes(v for p in px for v in p)+b' EI Q'",
          "x=doc.get_new_xref(); doc.update_object(x,'<<>>'); doc.update_stream(x,ii,compress=False)",
          "o=doc.xref_object(pg2.xref); doc.update_object(pg2.xref,o.replace('>>',' /Contents %d 0 R >>'%x)) if '/Contents' not in o else None",
          "assert [i['xref'] for i in doc[1].get_image_info(xrefs=True)]==[0]",
          "doc.save(d+'/source.pdf')",
        ].join("\n"),
        d,
        H_MASK,
        H_PHOTO,
      ],
      { encoding: "utf8" },
    );
    expect(py.status, py.stderr).toBe(0);
    res = stageProductImages(
      d,
      path.join(d, "source.pdf"),
      crops,
      [
        { productId: "embedded", contentHash: null, pageIndex: 0, bbox: [90, 90, 310, 310], packshotBbox: [100, 100, 300, 300] },
        { productId: "mask", contentHash: H_MASK, pageIndex: 0, bbox: null, packshotBbox: null },
        { productId: "pagecrop", contentHash: H_PHOTO, pageIndex: 0, bbox: null, packshotBbox: null },
        { productId: "overprinted", contentHash: null, pageIndex: 0, bbox: [90, 390, 310, 610], packshotBbox: [100, 400, 300, 600] },
        { productId: "nothing", contentHash: null, pageIndex: 0, bbox: null, packshotBbox: null },
        { productId: "inline", contentHash: null, pageIndex: 1, bbox: [90, 90, 310, 310], packshotBbox: [100, 100, 300, 300] },
      ],
      path.join(d, "public"),
    );
  }, 120_000);

  it("uses the first acceptable candidate in the fixed order and records the ones it tried before", () => {
    expect(res.embedded).toMatchObject({ quality: "acceptable_source", selected: "embedded" });
    expect(res.embedded.candidates.map((c) => c.method)).toEqual(["embedded"]);
    expect(res.embedded.candidates[0].source).toMatch(/^embedded:xref=\d+@p0\[100\.0,100\.0,300\.0,300\.0\]$/);

    expect(res.mask).toMatchObject({ quality: "acceptable_source", selected: "mask" });
    expect(res.mask.candidates.map((c) => [c.method, c.accepted])).toEqual([["embedded", false], ["mask", true]]);
    expect(res.mask.candidates[0]).toMatchObject({ sha256: null, rejected: ["no_packshot_rect"] });
    expect(res.mask.candidates[1].source).toBe(`mask:keywhite(tol=18):crops/${H_MASK}.png`);

    expect(res.pagecrop).toMatchObject({ quality: "acceptable_source", selected: "page_crop" });
    expect(res.pagecrop.candidates.map((c) => [c.method, c.accepted])).toEqual([["embedded", false], ["mask", false], ["page_crop", true]]);
    expect(res.pagecrop.candidates[1].rejected.join()).toMatch(/^background_not_white:/);
    expect(res.pagecrop.candidates[2].source).toBe(`page_crop:crops/${H_PHOTO}.png`);
  });

  it("a product with no acceptable candidate is needs_review (or missing), never a guessed image", () => {
    const o = res.overprinted;
    expect(o).toMatchObject({ quality: "needs_review", selected: null });
    expect(o.candidates.map((c) => c.method)).toEqual(["embedded", "mask", "page_crop", "offer_box"]);
    expect(o.candidates.every((c) => !c.accepted)).toBe(true);
    expect(o.candidates[0].rejected.join()).toMatch(/differs_from_print:/); // the print is not the PDF's picture
    expect(o.candidates[2].rejected).toContain("overprinted_or_clipped"); // so a crop of the print is refused too
    expect(o.candidates[3].rejected).toEqual(["offer_box_needs_review"]);

    expect(res.nothing).toMatchObject({ quality: "missing", selected: null, method: "none" });
    expect(res.nothing.candidates.every((c) => !c.accepted && c.sha256 === null)).toBe(true);
  });

  it("an image without an xref (inline image) rejects only the embedded candidate; the batch goes on to the print", () => {
    const r = res.inline; // before the fix the whole batch died with 'input error: bad xref'
    expect(r.candidates[0]).toMatchObject({ method: "embedded", accepted: false, sha256: null, rejected: ["embedded_no_xref"] });
    expect(r.candidates[0].source).toBe("embedded:no xref@p1[100.0,100.0,300.0,300.0]");
    expect(r.candidates.length).toBeGreaterThan(1);
    expect(r.candidates[1].method).toBe("mask"); // the printed packshot is tried next, under the same checks
    expect(r.candidates[1].sha256).toMatch(HEX64);
  });

  it("every candidate carries its source, and a pixel sha256 whenever it produced pixels; the written file is hashed too", () => {
    for (const r of Object.values(res)) {
      expect(r.sha256).toMatch(HEX64);
      expect(fs.existsSync(r.out)).toBe(true);
      for (const c of r.candidates) {
        expect(c.source.startsWith(`${c.method}:`)).toBe(true);
        if (c.width) expect(c.sha256).toMatch(HEX64);
        else expect(c.sha256).toBeNull();
      }
    }
    // the clean pack is the same picture whichever way it was found: embedded and mask agree on the pixels' shape
    expect(res.embedded.width).toBeGreaterThan(150);
    expect(res.mask.width).toBeGreaterThan(150);
  });
});

// ------------------------------------------------------------------ validate: metadata + factual / visual split
describe("validate: complete image-quality metadata, factual and visual reported separately", () => {
  let root: string;
  let base: ReturnType<typeof parseTexts>;
  beforeAll(() => {
    root = rootWithLog("imgstep-validate");
    base = parseTexts(readSrcTexts(root));
  });
  const clone = () => JSON.parse(JSON.stringify(base)) as typeof base;
  const check = (d: typeof base, name: string) => validateDataset(root, d, null).find((c) => c.name === name)!;
  const checkIn = (r: string, d: typeof base, name: string) => validateDataset(r, d, null).find((c) => c.name === name)!;
  const decisions = () => [...loadImageDecisions(root).decisions.values()];

  it("the current release passes both, and honours every reviewed decision", () => {
    const checks = validateDataset(root, base, null);
    const split = splitChecks(checks);
    expect(split.factual).toEqual({ passed: true, failed: [] });
    expect(checks.find((c) => c.name === "image_metadata")!.pass).toBe(true);
    expect(checks.find((c) => c.name === "image_decisions")).toMatchObject({ pass: true });
    expect(checks.find((c) => c.name === "image_decisions")!.detail).toMatch(/^\d+ reviewed image decision\(s\) honoured$/);
  });

  it("a live product without image.quality fails image_metadata, reported as visual (not factual)", () => {
    const d = clone();
    delete (d.catalog.products[0].image as { quality?: string }).quality;
    delete (d.catalog.products[1].image as { quality?: string }).quality;
    const checks = validateDataset(root, d, null);
    expect(checks.find((c) => c.name === "image_metadata")).toMatchObject({ pass: false });
    expect(checks.find((c) => c.name === "image_metadata")!.detail).toMatch(/^2: .*no image\.quality/);
    const split = splitChecks(checks);
    expect(split.factual.passed).toBe(true);
    expect(split.visual.passed).toBe(false);
    expect(split.visual.failed.join()).toMatch(/^image_metadata: /);
  });

  it("a placeholder decision shown as an image fails image_decisions; hidden (needs_review) it passes", () => {
    // Synthetic fixture: the live log has no effective placeholder after the image hotfix, so this test gets its own
    // temp root and logs a placeholder for a product (overriding any earlier line), then hides it in the cloned dataset
    // the way a release honouring that decision would.
    const own = rootWithLog("imgstep-validate-placeholder");
    const hidden = base.catalog.products.find((p) => p.image.quality === "acceptable_source" || p.image.quality === "verified_clean")!;
    expect(hidden).toBeDefined();
    appendPlaceholder(own, hidden.id, "test: synthetic placeholder decision");
    const dec = loadImageDecisions(own).decisions.get(hidden.id)!;
    expect(dec.decision).toBe("placeholder");
    const d = clone();
    const p = d.catalog.products.find((x) => x.id === dec.productId)!;
    p.image.quality = "needs_review"; // synthetic: the state a release honouring the placeholder is in
    expect(["needs_review", "missing"]).toContain(p.image.quality);
    p.image.quality = "acceptable_source";
    expect(checkIn(own, d, "image_decisions")).toMatchObject({ pass: false });
    expect(checkIn(own, d, "image_decisions").detail).toContain(dec.productId);
    expect(splitChecks(validateDataset(own, d, null)).factual.passed).toBe(true);
    p.image.quality = "needs_review";
    expect(checkIn(own, d, "image_decisions").pass).toBe(true);
  });

  it("a reviewed restore passes only with its reviewed asset at no more than its reviewed quality", () => {
    const dec = decisions().find((x) => restoreOk(x) && base.catalog.products.some((p) => p.id === x.productId))!;
    expect(dec).toBeDefined();
    const d = clone();
    const p = d.catalog.products.find((x) => x.id === dec.productId)!;
    const prefix = dec.recipe?.method === "v2" ? `/products/v2/${dec.productId}/` : `/products/v3/${dec.productId}/${dec.masterSha256!.slice(0, 12)}/`;
    p.image = { ...p.image, src: `${prefix}320.webp`, variants: undefined, quality: dec.quality };
    expect(check(d, "image_decisions").pass).toBe(true);
    p.image = { ...p.image, src: `/products/${dec.productId}.webp` }; // the pre-review picture
    expect(check(d, "image_decisions")).toMatchObject({ pass: false });
    expect(check(d, "image_decisions").detail).toMatch(/reviewed \/products\/v[23]\/.* but shows \/products\//);
    if (dec.quality !== "verified_clean") {
      p.image = { ...p.image, src: `${prefix}320.webp`, quality: "verified_clean" }; // never above the reviewed quality
      expect(check(d, "image_decisions").detail).toMatch(/allows/);
    }
  });
});

// ------------------------------------------------------------------ decision semantics (unit)
describe("decisions: placeholder stays a placeholder, a restore is the reviewed asset or nothing", () => {
  const img = (quality: Product["image"]["quality"] = "acceptable_source"): Product["image"] => ({ src: "/products/x.webp", width: 400, height: 400, quality });
  const reviews = [
    { by: "R1", verdict: "pass" },
    { by: "R2", verdict: "pass" },
  ];
  const sha = "a".repeat(64);
  const restore = (extra: Partial<ImageDecision> = {}): ImageDecision => ({ productId: "x", decision: "restore", producer: "P", quality: "acceptable_source", masterSha256: sha, recipe: { method: "xrefs" }, reviews, line: 1, ...extra });

  it("placeholder -> needs_review whatever a re-import staged", () => {
    expect(imageFromDecision({ productId: "x", decision: "placeholder", line: 1 }, img(), [])).toMatchObject({ image: { quality: "needs_review" }, applied: "placeholder" });
  });

  it("a restore without two independent passing reviews, or whose asset is absent, or a v2 asset, -> needs_review", () => {
    expect(imageFromDecision(restore({ reviews: [{ by: "R1", verdict: "pass" }] }), img(), []).image.quality).toBe("needs_review");
    expect(imageFromDecision(restore({ reviews: [{ by: "P", verdict: "pass" }, { by: "R1", verdict: "pass" }] }), img(), []).image.quality).toBe("needs_review"); // the producer does not count
    expect(imageFromDecision(restore({ reviews: [...reviews, { by: "R3", verdict: "fail" }] }), img(), []).image.quality).toBe("needs_review");
    expect(imageFromDecision(restore(), img(), [os.tmpdir()]).applied).toMatch(/not present/);
    expect(imageFromDecision(restore({ recipe: { method: "v2" } }), img(), []).image.quality).toBe("needs_review");
  });

  it("parity with recover.py valid_restore: unsafe defect, producer among the reviewers, quality above the ceiling -> refused", () => {
    expect(restoreRefusal(restore())).toBeNull();
    const refused: [Partial<ImageDecision>, RegExp][] = [
      [{ reviews: [{ by: "R1", verdict: "pass", defects: ["price_badge"] }, { by: "R2", verdict: "pass" }] }, /unsafe defect/],
      [{ reviews: [{ by: "R1", verdict: "pass" }, { by: "R2", verdict: "pass", defects: ["cut_off"] }] }, /unsafe defect/],
      [{ reviews: [...reviews, { by: "P", verdict: "pass" }] }, /producer reviewed own candidate/], // two other passes do not excuse it
      [{ quality: "verified_clean" }, /above ceiling acceptable_source/], // default ceiling
      [{ quality: "verified_clean", ceiling: "acceptable_source" }, /above ceiling acceptable_source/],
      [{ quality: "needs_review" }, /quality needs_review above ceiling/],
      [{ quality: undefined }, /quality \(none\)/],
      [{ ceiling: "needs_review" }, /ceiling needs_review is not a restorable quality/],
      [{ reviews: [{ by: "R1", verdict: "pass" }, { verdict: "pass" }] }, /names no reviewer/],
      [{ masterSha256: undefined }, /no reviewed pixel sha256/],
    ];
    for (const [extra, why] of refused) {
      const d = restore(extra);
      expect(restoreRefusal(d), JSON.stringify(extra)).toMatch(why);
      expect(imageFromDecision(d, img("acceptable_source"), []).image.quality).toBe("needs_review");
      const shown = { id: "x", image: { src: `/products/v3/x/${sha.slice(0, 12)}/320.webp`, width: 320, height: 320, quality: "acceptable_source" } } as Product;
      expect(decisionViolation(shown, d)).toMatch(/is not reviewed/);
    }
    // a non-unsafe defect noted by a passing reviewer does not block (recover.py UNSAFE is the list)
    expect(restoreRefusal(restore({ reviews: [{ by: "R1", verdict: "pass", defects: ["excess_empty_space"] }, { by: "R2", verdict: "pass" }] }))).toBeNull();
  });

  it("a hand-written restore line recover.py would refuse is refused at re-import (staging) and at publish validation", () => {
    const root = rootWithLog("imgstep-forged-line");
    const base = parseTexts(readSrcTexts(root));
    const real = [...loadImageDecisions(root).decisions.values()].find((x) => restoreOk(x) && x.recipe?.method !== "v2" && base.catalog.products.some((p) => p.id === x.productId))!;
    expect(real).toBeDefined();
    // a release that shows exactly the reviewed asset at the reviewed quality: honoured while the real line is the latest
    const shown = base.catalog.products.find((p) => p.id === real.productId)!;
    shown.image = { ...shown.image, src: `${reviewedPrefix(real)}320.webp`, width: 320, height: 320, variants: undefined, quality: real.quality };
    expect(validateDataset(root, base, null).find((x) => x.name === "image_decisions")!.pass).toBe(true);
    const rest = Object.fromEntries(Object.entries(real).filter(([k]) => k !== "line")) as Omit<typeof real, "line">;
    const forged: Record<string, object> = {
      price_badge: { ...rest, reviews: [{ by: "R1", verdict: "pass", defects: ["price_badge"] }, { by: "R2", verdict: "pass" }] },
      producer: { ...rest, producer: "R1", reviews: [{ by: "R1", verdict: "pass" }, { by: "R2", verdict: "pass" }, { by: "R3", verdict: "pass" }] },
      ceiling: { ...rest, quality: "verified_clean", ceiling: "acceptable_source", reviews: [{ by: "R1", verdict: "pass" }, { by: "R2", verdict: "pass" }] },
    };
    const original = logBytes(root);
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-pub-"));
    dirs.push(pub);
    const dir = path.join(pub, ...reviewedPrefix(real).split("/").filter(Boolean));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of [160, 320, 640]) fs.writeFileSync(path.join(dir, `${s}.webp`), "");
    for (const [name, line] of Object.entries(forged)) {
      fs.writeFileSync(decisionsPath(root), Buffer.concat([original, Buffer.from(JSON.stringify(line) + "\n")]));
      const log = loadImageDecisions(root);
      expect(log.errors).toEqual([]);
      expect(restoreRefusal(log.decisions.get(real.productId)!), name).not.toBeNull();
      // re-import: the staged product gets no image although the reviewed asset files are present
      const products = [{ id: real.productId, image: { src: "/products/new.webp", width: 300, height: 300 } }] as Product[];
      const applied = applyStagedImages(products, new Set([real.productId]), { [real.productId]: { width: 300, height: 300, quality: "acceptable_source" } }, log, [pub]);
      expect(products[0].image.quality, name).toBe("needs_review");
      expect(applied[real.productId], name).toMatch(/^restore not honoured: /);
      // publish validation: the release that shows the reviewed asset now breaks the (latest) decision
      const c = validateDataset(root, base, null).find((x) => x.name === "image_decisions")!;
      expect(c.pass, name).toBe(false);
      expect(c.detail, name).toMatch(new RegExp(`${real.productId}.*is not reviewed`));
    }
    fs.writeFileSync(decisionsPath(root), original);
    expect(validateDataset(root, base, null).find((x) => x.name === "image_decisions")!.pass).toBe(true);
  });

  it("a reviewed v3 restore whose files exist -> exactly those files at the decision's quality", () => {
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-pub-"));
    dirs.push(pub);
    const dir = path.join(pub, "products", "v3", "x", sha.slice(0, 12));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of [160, 320, 640]) fs.writeFileSync(path.join(dir, `${s}.webp`), "");
    const r = imageFromDecision(restore({ quality: "verified_clean", ceiling: "verified_clean" }), img("needs_review"), [pub]);
    expect(r.image).toMatchObject({ src: `/products/v3/x/${sha.slice(0, 12)}/320.webp`, width: 320, quality: "verified_clean" });
    expect(r.image.variants!.map((v) => v.width)).toEqual([160, 320, 640]);
    const p = { id: "x", image: r.image } as Product;
    expect(decisionViolation(p, restore({ quality: "verified_clean", ceiling: "verified_clean" }))).toBeNull();
    expect(decisionViolation(p, restore({ quality: "acceptable_source" }))).toMatch(/allows acceptable_source/); // never above the reviewed quality
  });

  it("duplicate lines for one product: the latest line wins (append-only log), and validation follows it", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-dup-"));
    dirs.push(root);
    fs.mkdirSync(path.dirname(decisionsPath(root)), { recursive: true });
    const line = (o: object) => JSON.stringify(o);
    fs.writeFileSync(
      decisionsPath(root),
      [
        line({ productId: "x", decision: "restore", producer: "P", quality: "acceptable_source", masterSha256: sha, recipe: { method: "xrefs" }, reviews }),
        line({ productId: "y", decision: "placeholder" }),
        line({ productId: "x", decision: "placeholder", reason: "second look: clipped" }),
        line({ productId: "y", decision: "restore", producer: "P", quality: "acceptable_source", masterSha256: sha, recipe: { method: "xrefs" }, reviews }),
        "",
      ].join("\n"),
    );
    const log = loadImageDecisions(root);
    expect(log.errors).toEqual([]);
    expect(log.decisions.get("x")).toMatchObject({ decision: "placeholder", line: 3 });
    expect(log.decisions.get("y")).toMatchObject({ decision: "restore", line: 4 });
    const shown = { id: "x", image: { src: `/products/v3/x/${sha.slice(0, 12)}/320.webp`, width: 320, height: 320, quality: "acceptable_source" } } as Product;
    expect(decisionViolation(shown, log.decisions.get("x")!)).toMatch(/placeholder decision \(line 3\)/);
  });

  it("an unreadable line is reported, never skipped (stageImages and validate refuse to guess)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-bad-"));
    dirs.push(root);
    fs.mkdirSync(path.dirname(decisionsPath(root)), { recursive: true });
    fs.writeFileSync(decisionsPath(root), '{"productId":"x","decision":"placeholder"}\n{not json\n{"productId":"y","decision":"maybe"}\n');
    expect(loadImageDecisions(root).errors).toEqual([expect.stringMatching(/^decisions\.jsonl line 2: /), expect.stringMatching(/^decisions\.jsonl line 3: needs productId/)]);
  });
});

// ------------------------------------------------------------------ the log survives every release flow
// FIXTURE_RUN source (a prepared extractor run, no PDF): the image step does not run here, so these tests show that the
// log is kept byte-identical and enforced by validation / publish / rollback; that the step applies it is the PDF block.
describe("decisions.jsonl is kept and enforced through publish, rollback, re-import, reprocessing and a duplicate import", () => {
  let root: string;
  let before: Buffer;
  let s7: string; // the repository's current (S7 image) release
  let first: ReturnType<typeof runPipeline>;
  let v: string;
  const asm = (r: ReturnType<typeof runPipeline>) => r.state.steps.assemble.output as { inDatasets: boolean; version: string };
  const honoured = (texts: ReturnType<typeof readSrcTexts>) => validateDataset(root, parseTexts(texts), null).find((c) => c.name === "image_decisions")!;
  const expectLogIntact = () => expect(logBytes(root).equals(before)).toBe(true);

  beforeAll(() => {
    root = rootWithLog("imgstep-survive");
    before = logBytes(root);
    s7 = readPointer(root)!.current;
    writeCatalogAssets(root, "spar-5026", 3);
    first = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    if (!asm(first).inDatasets) {
      writeProductAssets(root, (first.state.steps.identity.output?.newProductIds as string[]) ?? []);
      first = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    }
    v = asm(first).version;
  }, T);

  it("build: the new version passes visual validation (decisions honoured) and the log is untouched", () => {
    expect(asm(first).inDatasets).toBe(true);
    const m = readManifest(root, v);
    expect(m.validation.passed).toBe(true);
    expect(m.validation.checks.find((c) => c.name === "image_decisions")).toMatchObject({ pass: true });
    expect(m.validation.checks.find((c) => c.name === "image_metadata")).toMatchObject({ pass: true });
    expect(first.state.steps.validate.output).toMatchObject({ factual: { passed: true }, visual: { passed: true } });
    expectLogIntact();
  }, T);

  // runs before publish/re-import: a re-import of the same source reuses this run id and records it as a duplicate
  it("reprocessing (resume of the run from its state, every step after identity re-executed) rebuilds the same version and leaves the log as it was", () => {
    const bytes = Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "datasets", v, f), "utf8")]));
    const stateFile = path.join(root, ".ingest", "runs", first.runId, "run.json");
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const order = Object.keys(st.steps);
    for (const n of order.slice(order.indexOf("identity") + 1)) Object.assign(st.steps[n], { status: "pending", inputHash: null, outputHash: null, output: null, finishedAt: null });
    st.status = "running";
    fs.writeFileSync(stateFile, JSON.stringify(st));
    const again = runPipeline(root, { source: "", resume: first.runId });
    expect(again.executed).toContain("assemble");
    expect(asm(again).version).toBe(v);
    for (const f of DATA_FILES) expect(fs.readFileSync(path.join(root, "datasets", v, f), "utf8")).toBe(bytes[f]);
    expect(readPointer(root)!.current).toBe(s7); // reprocessing never publishes
    expectLogIntact();
  }, T);

  it("publish needs --yes and a named approver; publishing keeps the log byte-identical and honoured", () => {
    signOff(root, v);
    const plan = publish(root, v, { by: "approver", allowPending: true });
    expect(plan.done).toBe(false); // no --yes: plan only
    expect(publish(root, v, { yes: true, allowPending: true }).refused.join()).toMatch(/--by <name> is required/);
    expect(publish(root, v, { yes: true, by: "   ", allowPending: true }).done).toBe(false);
    expect(readPointer(root)!.current).toBe(s7);
    const done = publish(root, v, { yes: true, by: "approver", allowPending: true });
    expect(done.refused).toEqual([]);
    expect(done.done).toBe(true);
    expect(readPointer(root)).toMatchObject({ current: v, publishedBy: "approver" });
    expect(readHistory(root).at(-1)).toMatchObject({ action: "publish", to: v, by: "approver" });
    expectLogIntact();
    expect(honoured(readSrcTexts(root)).pass).toBe(true);
  }, T);

  it("re-import of the same source is a duplicate: no new version, the log untouched", () => {
    const versions = listVersions(root);
    const again = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    expect(again.state.status).toBe("duplicate");
    expect(listVersions(root)).toEqual(versions);
    expectLogIntact();
  }, T);

  it("rollback to the previous release keeps the log; the restored data still honours it", () => {
    const r = rollback(root, { by: "approver", reason: "test rollback", yes: true });
    expect(r.refused).toEqual([]);
    expect(r).toMatchObject({ from: v, to: s7, done: true });
    expect(r.warnings).toBeUndefined();
    expectLogIntact();
    expect(honoured(readSrcTexts(root)).pass).toBe(true);
  }, T);

  it("rollback to a (forged, audited) release that shows a placeholder-decided product as an image is refused", () => {
    const cur = readPointer(root)!.current;
    const texts = { ...readVersionTexts(root, cur) };
    const cat = JSON.parse(texts["catalog.json"]);
    // Synthetic fixture: log a placeholder (in this temp root's log copy, restored at the end) for a product
    // (it overrides any earlier line); the live log has no effective placeholder after the image hotfix.
    const hiddenP = cat.products.find((p: Product) => p.image.quality === "acceptable_source" || p.image.quality === "verified_clean")!;
    expect(hiddenP).toBeDefined();
    appendPlaceholder(root, hiddenP.id, "test: synthetic placeholder decision");
    const withLine = logBytes(root);
    const placeholder = loadImageDecisions(root).decisions.get(hiddenP.id)!;
    expect(placeholder.decision).toBe("placeholder");
    const p = cat.products.find((x: Product) => x.id === placeholder.productId);
    p.image.quality = "acceptable_source";
    texts["catalog.json"] = JSON.stringify(cat, null, 2) + "\n";
    const forged = computeVersion(texts, "2026-12-08");
    fs.mkdirSync(path.join(root, "datasets", forged), { recursive: true });
    for (const f of DATA_FILES) fs.writeFileSync(path.join(root, "datasets", forged, f), texts[f]);
    const m = JSON.parse(JSON.stringify(readManifest(root, cur)));
    Object.assign(m, { version: forged, files: fileHashes(texts) });
    fs.writeFileSync(path.join(root, "datasets", forged, "manifest.json"), JSON.stringify(m, null, 2));
    signOff(root, forged);
    const r = rollback(root, { to: forged, by: "approver", reason: "test", yes: true });
    expect(r.done).toBe(false);
    expect(r.refused.join()).toMatch(new RegExp(`image_decisions: .*${placeholder.productId}`));
    // review M3 B-M1: the emergency flag covers only a release that was live before; this one never was
    const withFlag = rollback(root, { to: forged, by: "approver", reason: "test", yes: true, acceptImageRegressions: true });
    expect(withFlag.done).toBe(false);
    expect(withFlag.refused.join()).toMatch(new RegExp(`image_decisions: .*${placeholder.productId}`));
    expect(readPointer(root)!.current).toBe(cur);
    expect(logBytes(root).equals(withLine)).toBe(true); // rollbacks left the log as it was (with the synthetic line)
    fs.writeFileSync(decisionsPath(root), before); // siblings share this root: back to the real log
    expectLogIntact();
  }, T);

  it("rollback to the grandfathered sprint 6 release without --accept-image-regressions is refused with the number of affected products, and moves nothing", () => {
    const cur = readPointer(root)!.current;
    const historyBefore = readHistory(root).length;
    const snap = readSrcTexts(root);
    for (const yes of [false, true]) {
      const plan = rollback(root, { to: SPRINT6, by: "approver", reason: "test legacy", yes });
      expect(plan.done).toBe(false);
      const msg = plan.refused.join("\n");
      expect(msg).toMatch(/grandfathered .* release and would show \d+ product\(s\) against the S8 image rules \(image_metadata: \d+, image_decisions: \d+\)/);
      expect(msg).toMatch(/--accept-image-regressions/);
      expect(plan.imageRegressions).toMatchObject({ rules: ["image_metadata", "image_decisions"], accepted: false });
      expect(plan.imageRegressions!.products).toBeGreaterThan(0);
      expect(msg).toContain(`would show ${plan.imageRegressions!.products} product(s)`);
      expect(plan.warnings!.join("\n")).toMatch(/predates the rule image_metadata/);
      expect(plan.warnings!.join("\n")).toMatch(/predates the rule image_decisions/);
    }
    expect(readPointer(root)!.current).toBe(cur);
    expect(readHistory(root)).toHaveLength(historyBefore);
    expect(readSrcTexts(root)).toEqual(snap);
    expectLogIntact();
  }, T);

  it("rollback to the grandfathered sprint 6 release with --accept-image-regressions proceeds, names every S8 image rule it predates and records the acknowledgement", () => {
    const plan = rollback(root, { to: SPRINT6, by: "approver", reason: "test legacy", acceptImageRegressions: true });
    expect(plan.refused).toEqual([]);
    expect(plan.warnings!.join("\n")).toMatch(/predates the rule image_metadata/);
    expect(plan.warnings!.join("\n")).toMatch(/predates the rule image_decisions/);
    expect(plan.imageRegressions).toMatchObject({ rules: ["image_metadata", "image_decisions"], accepted: true });
    const products = plan.imageRegressions!.products;
    expect(products).toBeGreaterThan(0);
    const done = rollback(root, { to: SPRINT6, by: "approver", reason: "test legacy", yes: true, acceptImageRegressions: true });
    expect(done.done).toBe(true);
    expect(readPointer(root)!.current).toBe(SPRINT6);
    expect(readHistory(root).at(-1)).toMatchObject({
      action: "rollback",
      to: SPRINT6,
      by: "approver",
      note: "pre-S8 image rules not met: image_metadata, image_decisions",
      imageRegressionsAccepted: { rules: ["image_metadata", "image_decisions"], products },
    });
    expectLogIntact();
  }, T);

  it("every version built or restored here passes image_decisions against the log (one decision per product)", () => {
    for (const ver of [v, s7]) {
      const c = validateDataset(root, parseTexts(readVersionTexts(root, ver)), null).find((x) => x.name === "image_decisions")!;
      expect(c.pass, `${ver}: ${c.detail}`).toBe(true);
    }
    expectLogIntact();
  }, T);
});

// ------------------------------------------------------------------ review M3 B-M1: emergency rollback past a later decision
describe("a decision logged after a release does not lock the emergency rollback to it (review M3 B-M1)", () => {
  it("rollback to the previous release: refused without --accept-image-regressions, allowed with it (warning names the ids, history records it); publish stays refused", () => {
    const root = rootWithLog("imgstep-later-decision");
    const { current: cur, previous: prev } = readPointer(root)!;
    expect(prev).toBeTruthy();
    // Fixture: the live log may already hold decisions logged AFTER the previous release (the image hotfix re-cropped a
    // product and logged a new restore, so the two releases show different reviewed images of it), which makes that
    // rollback legitimately refused. Establish the premise instead of assuming it: in this temp copy only, drop every
    // log line of each product whose decision the previous release does not honour. No decision, no violation: both
    // releases then honour the log, as when this rollback was first reviewed.
    const prevProducts = parseTexts(readVersionTexts(root, prev!)).catalog.products;
    const unhonoured = new Set<string>();
    for (const [id, d] of loadImageDecisions(root).decisions) {
      const p = prevProducts.find((x) => x.id === id);
      if (p && decisionViolation(p, d)) unhonoured.add(id);
    }
    const kept = fs.readFileSync(decisionsPath(root), "utf8").split(/\r?\n/).filter((l) => {
      if (!l.trim()) return true;
      try {
        return !unhonoured.has((JSON.parse(l) as { productId: string }).productId);
      } catch {
        return true;
      }
    });
    fs.writeFileSync(decisionsPath(root), kept.join("\n"));
    expect(rollback(root, { by: "approver", reason: "baseline" }).refused).toEqual([]); // rollback-able before the new line
    // the reviewer's scenario: ONE placeholder decision for a product both releases show as an image
    const curIds = new Set(parseTexts(readVersionTexts(root, cur)).catalog.products.map((p) => p.id));
    const decided = loadImageDecisions(root).decisions;
    const shown = parseTexts(readVersionTexts(root, prev!)).catalog.products.find(
      (p) => curIds.has(p.id) && !decided.has(p.id) && (p.image.quality === "acceptable_source" || p.image.quality === "verified_clean"),
    )!;
    expect(shown).toBeDefined();
    const sep = logBytes(root).at(-1) === 0x0a ? "" : "\n";
    fs.appendFileSync(decisionsPath(root), `${sep}${JSON.stringify({ productId: shown.id, decision: "placeholder", reason: "test: decided after both releases" })}\n`);
    for (const ver of [cur, prev!]) expect(validateDataset(root, parseTexts(readVersionTexts(root, ver)), null).find((c) => c.name === "image_decisions")!.pass, ver).toBe(false);
    const historyBefore = readHistory(root).length;
    const snap = readSrcTexts(root);

    for (const yes of [false, true]) {
      const r = rollback(root, { by: "approver", reason: "emergency", yes });
      expect(r.done).toBe(false);
      const msg = r.refused.join("\n");
      expect(msg).toMatch(new RegExp(`re-validation of ${prev} failed: image_decisions: 1: ${shown.id}: placeholder decision`));
      expect(msg).toMatch(/--accept-image-regressions/);
      expect(r.imageRegressions).toEqual({ rules: ["image_decisions"], products: 1, accepted: false });
    }
    expect(readPointer(root)!.current).toBe(cur);
    expect(readHistory(root)).toHaveLength(historyBefore);
    expect(readSrcTexts(root)).toEqual(snap);

    const done = rollback(root, { by: "approver", reason: "emergency", yes: true, acceptImageRegressions: true });
    expect(done.refused).toEqual([]);
    expect(done).toMatchObject({ from: cur, to: prev, done: true, imageRegressions: { rules: ["image_decisions"], products: 1, accepted: true } });
    expect(done.warnings!.join("\n")).toMatch(new RegExp(`^WARNING: ${prev} was live before but breaks 1 reviewed image decision\\(s\\).*: ${shown.id}$`, "m"));
    expect(readPointer(root)).toMatchObject({ current: prev, previous: cur });
    expect(readHistory(root).at(-1)).toMatchObject({
      action: "rollback",
      from: cur,
      to: prev,
      reason: "emergency",
      note: `image decisions overridden (--accept-image-regressions): ${shown.id}`,
      imageRegressionsAccepted: { rules: ["image_decisions"], products: 1 },
    });

    // publish has no such path: the release just rolled back from is refused against the same log line
    const historyAfter = readHistory(root).length;
    const pub = publish(root, cur, { by: "approver", yes: true, allowPending: true });
    expect(pub.done).toBe(false);
    expect(pub.refused.join("\n")).toMatch(new RegExp(`image_decisions: 1: ${shown.id}: placeholder decision`));
    expect(readPointer(root)!.current).toBe(prev);
    expect(readHistory(root)).toHaveLength(historyAfter);
  }, T);
});

// ------------------------------------------------------------------ PDF source: the image step itself applies the log
/**
 * A real `npm run ingest` of a (synthetic) PDF: page render, extractor (vision OFF, its page cache seeded with known
 * records so the offers are fixed), identity with the image step (assets.py on the PDF + applyStagedImages), assemble,
 * validate. Reviewers log decisions for the products this import minted; then reprocessing, re-import and a product
 * printed twice must all come out as the log says, and the log itself must stay byte-identical.
 * A product printed twice in one catalogue is assembled as two products (two offers, two ids: `<id>` and `<id>-2`), each
 * with its own image job; a decision is keyed by product id, so it never carries over to the other printing.
 */
describe("PDF source: the image step applies the decision log on import, reprocessing, re-import and a product printed twice", () => {
  const CAT = "spar-5026";
  let root: string;
  let pdf: string;
  let s7: string;
  let first: ReturnType<typeof runPipeline>;
  let ids: { yog: string; yog2: string; cheese: string; pasta: string };
  let logged: Buffer; // the log after the reviewers' lines were appended
  let v2: string;
  const SHA = "d".repeat(64);
  const asm = (r: ReturnType<typeof runPipeline>) => r.state.steps.assemble.output as { inDatasets: boolean; version: string };
  const assets = (r: ReturnType<typeof runPipeline>) =>
    JSON.parse(fs.readFileSync(path.join(root, ".ingest", "runs", r.runId, "assets.json"), "utf8")) as {
      products: Record<string, { groupId: string; duplicateGroupIds?: string[]; quality: string; staged?: string; decision?: string }>;
    };
  const imagesOf = (version: string) => {
    const cat = JSON.parse(fs.readFileSync(path.join(root, "datasets", version, "catalog.json"), "utf8")) as { products: Product[] };
    return Object.fromEntries(cat.products.filter((p) => Object.values(ids).includes(p.id)).map((p) => [p.id, p.image]));
  };
  const expectAsLogged = (r: ReturnType<typeof runPipeline>, version: string) => {
    const a = assets(r).products;
    expect(a[ids.yog].decision).toBe(`restore /products/v3/${ids.yog}/${SHA.slice(0, 12)}/`);
    expect(a[ids.cheese].decision).toBe("placeholder");
    expect(a[ids.pasta].decision).toBe("restore not honoured: a reviewer reported an unsafe defect");
    const im = imagesOf(version);
    expect(im[ids.yog]).toMatchObject({ src: `/products/v3/${ids.yog}/${SHA.slice(0, 12)}/320.webp`, width: 320, height: 320, quality: "acceptable_source" });
    expect(im[ids.yog].variants!.map((x) => x.width)).toEqual([160, 320, 640]);
    expect(im[ids.cheese].quality).toBe("needs_review"); // placeholder although the PDF gave an acceptable candidate
    expect(im[ids.pasta].quality).toBe("needs_review"); // a refused restore is a placeholder
    // the second printing has no line of its own: it stays an unreviewed placeholder, it never inherits the restore
    expect(a[ids.yog2].decision).toBeUndefined();
    expect(im[ids.yog2].quality).toBe("needs_review");
    expect(im[ids.yog2].src).not.toContain("/products/v3/");
    const m = readManifest(root, version);
    expect(m.validation.checks.find((c) => c.name === "image_decisions")).toMatchObject({ pass: true });
    expect(m.validation.passed).toBe(true);
  };

  beforeAll(() => {
    root = rootWithLog("imgstep-pdf");
    s7 = readPointer(root)!.current;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-pdf-"));
    dirs.push(d);
    pdf = path.join(d, "261209-1-Katalog_5026.pdf");
    // three pages, each with the printed validity and one packshot (an image on white) at [60,100,260,300]; then the
    // extractor's own cache key for this PDF (pdfSha256, pipelineVersion, metaKey), so the seeded pages are resumed
    const py = spawnSync(
      pythonBin(),
      [
        "-c",
        [
          "import sys,json,pymupdf",
          "from PIL import Image, ImageDraw",
          "d,out=sys.argv[1],sys.argv[2]",
          "im=Image.new('RGB',(300,300),(255,255,255)); dr=ImageDraw.Draw(im)",
          "for i,r in enumerate(range(110,10,-10)): dr.ellipse((150-r,150-r,150+r,150+r),fill=((40*i)%256,(90+25*i)%256,(200-15*i)%256))",
          "im.save(d+'/pack.png')",
          "doc=pymupdf.open()",
          "for p in range(3):",
          "  pg=doc.new_page(width=600,height=800); pg.insert_text((40,40),'Ponudba velja od 10. 12. do 16. 12. 2026.',fontsize=10)",
          "  pg.insert_image(pymupdf.Rect(60,100,260,300),filename=d+'/pack.png')",
          "doc.save(out)",
          "sys.path.insert(0,'.')",
          "from scripts.catalog.extract import run as R",
          "info=R.intake(out); meta=R._meta.catalog_meta([R.page_facts(info['doc'][i]) for i in range(info['pages'])])",
          "print(json.dumps({'sha':info['pdfSha256'],'pv':R.PIPELINE_VERSION,'metaKey':R._meta_key(meta),'validTo':(meta.get('validTo') or {}).get('value')}))",
        ].join("\n"),
        d,
        pdf,
      ],
      { encoding: "utf8", cwd: REPO, env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
    );
    expect(py.status, py.stderr).toBe(0);
    const key = JSON.parse(py.stdout.trim().split("\n").at(-1)!) as { sha: string; pv: string; metaKey: string; validTo: string };
    expect(key.validTo).toBe("2026-12-16"); // the printed validity is read from the PDF, not supplied by the test
    const template = JSON.parse(fs.readFileSync(path.join(FIXTURE_RUN, "records.jsonl"), "utf8").split("\n")[0]) as ExtractionRecord;
    const f = (value: unknown, text: string) => ({ value, evidence: [{ method: "text_layer", text }], confidence: 0.98 });
    const rec = (page: number, g: number, name: string, brand: string, cents: number, qty: number, unit: string, cat: string) => ({
      ...template,
      source: { pdfSha256: key.sha, sourceFile: path.basename(pdf), catalogId: CAT, pdfPageIndex: page, printedPageLabel: String(page + 1), groupId: `p${page + 1}-g${g}`, groupBbox: [50, 90, 280, 360], pageSize: { width: 600, height: 800 }, pipelineVersion: key.pv },
      packshot: { method: "embedded_image", bbox: [60, 100, 260, 300], contentHash: null },
      fields: { name: f(name, name), brand: f(brand, brand), priceCents: f(cents, (cents / 100).toFixed(2).replace(".", ",")), packQuantity: f(qty, `${qty} ${unit}`), packUnit: f(unit, `${qty} ${unit}`), category: f(cat, cat) },
      state: "verified",
      stateReason: null,
    });
    const yog = rec(0, 1, "Jogurt navadni", "Testna mlekarna", 129, 500, "g", "Jogurti");
    const pages = [
      [yog],
      [rec(1, 1, "Sir gauda", "Testna sirarna", 349, 250, "g", "Siri")],
      // the yoghurt printed again on the last page: identical fields, a second printing (another group)
      [rec(2, 1, "Testenine polžki", "Testni mlin", 89, 500, "g", "Testenine"), { ...yog, source: { ...yog.source, pdfPageIndex: 2, printedPageLabel: "3", groupId: "p3-g2" } }],
    ];
    const cache = path.join(root, ".ingest", "cache", "extract", `${key.sha.slice(0, 16)}-${CAT}`, "pages");
    fs.mkdirSync(cache, { recursive: true });
    pages.forEach((records, i) =>
      fs.writeFileSync(
        path.join(cache, `${String(i).padStart(3, "0")}.json`),
        JSON.stringify({ pdfSha256: key.sha, pipelineVersion: key.pv, catalogId: CAT, visionMode: "off", metaKey: key.metaKey, schema: "sparko.extract.page/1", pdfPageIndex: i, stats: {}, facts: {}, records, complete: true }),
      ),
    );
    first = runPipeline(root, { source: pdf, today: TODAY });
    const fresh = (first.state.steps.identity.output?.newProductIds as string[]) ?? [];
    const by = (prefix: string, second = false) => fresh.find((x) => x.startsWith(prefix) && x.endsWith("-2") === second)!;
    ids = { yog: by("jogurt-navadni"), yog2: by("jogurt-navadni", true), cheese: by("sir-gauda"), pasta: by("testenine-polzki") };
  }, T);

  it("first import: assets.py stages every new product from the PDF, nobody reviewed it so it is shown as needs_review; the product printed twice is two products, each with its own image job", () => {
    expect(first.state.status, JSON.stringify(Object.entries(first.state.steps).filter(([, s]) => s.error)).slice(0, 3000)).not.toBe("failed");
    expect(first.state.steps.extract.output).toMatchObject({ records: 4, pagesResumed: [0, 1, 2] }); // the seeded pages, not a re-extraction
    expect(Object.values(ids).every(Boolean)).toBe(true);
    const a = assets(first).products;
    expect(Object.keys(a).sort()).toEqual(Object.values(ids).sort());
    expect(ids.yog2).toBe(`${ids.yog}-2`);
    expect(a[ids.yog]).toMatchObject({ groupId: "p1-g1" });
    expect(a[ids.yog2]).toMatchObject({ groupId: "p3-g2" });
    for (const id of Object.values(ids)) expect(a[id].duplicateGroupIds).toBeUndefined();
    for (const id of Object.values(ids)) {
      expect(a[id]).toMatchObject({ staged: "acceptable_source", quality: "needs_review" });
      expect(a[id].decision).toBeUndefined();
    }
    expect(asm(first).inDatasets).toBe(true);
    for (const im of Object.values(imagesOf(asm(first).version))) expect(im.quality).toBe("needs_review");
  }, T);

  it("reprocessing after reviewers logged decisions: the same command re-runs the image step with the new log (restore, placeholder, refused restore)", () => {
    const dir = path.join(root, "public", "products", "v3", ids.yog, SHA.slice(0, 12));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of [160, 320, 640]) fs.writeFileSync(path.join(dir, `${s}.webp`), webpHeader(s, s));
    const two = [{ by: "R1", verdict: "pass", defects: [] }, { by: "R2", verdict: "pass", defects: [] }];
    const lines = [
      { productId: ids.yog, catalogId: CAT, decision: "restore", producer: "PA", recipe: { method: "xrefs" }, masterSha256: SHA, ceiling: "acceptable_source", quality: "acceptable_source", reviews: two },
      { productId: ids.cheese, catalogId: CAT, decision: "placeholder", producer: "PA", reviews: [] },
      // reviewed files exist for it too, but a reviewer reported a price badge: recover.py would refuse it
      { productId: ids.pasta, catalogId: CAT, decision: "restore", producer: "PA", recipe: { method: "xrefs" }, masterSha256: SHA, ceiling: "acceptable_source", quality: "acceptable_source", reviews: [{ by: "R1", verdict: "pass", defects: ["price_badge"] }, two[1]] },
    ];
    const pdir = path.join(root, "public", "products", "v3", ids.pasta, SHA.slice(0, 12));
    fs.mkdirSync(pdir, { recursive: true });
    for (const s of [160, 320, 640]) fs.writeFileSync(path.join(pdir, `${s}.webp`), webpHeader(s, s));
    fs.appendFileSync(decisionsPath(root), lines.map((l) => JSON.stringify(l) + "\n").join(""));
    logged = logBytes(root);
    const again = runPipeline(root, { source: pdf, today: TODAY });
    expect(again.runId).toBe(first.runId);
    expect(again.skipped).toContain("extract");
    expect(again.executed).toContain("identity"); // the changed log is an input of the image step
    v2 = asm(again).version;
    expect(v2).not.toBe(asm(first).version);
    expectAsLogged(again, v2);
    expect(readPointer(root)!.current).toBe(s7); // reprocessing never publishes
    expect(logBytes(root).equals(logged)).toBe(true);
  }, T);

  it("reprocessing from extraction (extractor resumed from its page cache, every later step re-executed) rebuilds the same version", () => {
    const bytes = Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "datasets", v2, f), "utf8")]));
    const stateFile = path.join(root, ".ingest", "runs", first.runId, "run.json");
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const order = Object.keys(st.steps);
    for (const n of order.slice(order.indexOf("extract"))) Object.assign(st.steps[n], { status: "pending", inputHash: null, outputHash: null, output: null, finishedAt: null });
    st.status = "running";
    fs.writeFileSync(stateFile, JSON.stringify(st));
    const again = runPipeline(root, { source: "", resume: first.runId });
    expect(again.executed).toEqual(expect.arrayContaining(["extract", "identity", "assemble", "validate"]));
    expect(again.state.steps.extract.output).toMatchObject({ pagesResumed: [0, 1, 2] });
    expect(asm(again).version).toBe(v2);
    for (const f of DATA_FILES) expect(fs.readFileSync(path.join(root, "datasets", v2, f), "utf8")).toBe(bytes[f]);
    expectAsLogged(again, v2);
    expect(logBytes(root).equals(logged)).toBe(true);
  }, T);

  it("publish, then re-import of the same PDF is a duplicate; after a rollback the re-import mints the products again and the log decides their images again", () => {
    signOff(root, v2);
    expect(publish(root, v2, { yes: true, by: "approver", allowPending: true }).done).toBe(true);
    const versions = listVersions(root);
    const dup = runPipeline(root, { source: pdf, today: TODAY });
    expect(dup.state.status).toBe("duplicate");
    expect(listVersions(root)).toEqual(versions);
    expect(validateDataset(root, parseTexts(readSrcTexts(root)), null).find((c) => c.name === "image_decisions")!.pass).toBe(true);

    expect(rollback(root, { by: "approver", reason: "test", yes: true })).toMatchObject({ to: s7, done: true });
    const re = runPipeline(root, { source: pdf, today: TODAY });
    expect(re.state.status).not.toBe("duplicate");
    expect(re.executed).toContain("identity");
    expect([...((re.state.steps.identity.output?.newProductIds as string[]) ?? [])].sort()).toEqual(Object.values(ids).sort());
    expect(asm(re).version).toBe(v2);
    expectAsLogged(re, v2);
    expect(logBytes(root).equals(logged)).toBe(true);
  }, T);
});

// ------------------------------------------------------------------ staging: duplicates and re-imported reviewed products
describe("staging: a product printed twice gets one image; a re-imported reviewed product gets its decision, not the new crop", () => {
  const rec = (groupId: string, contentHash: string) => ({ source: { groupId, groupBbox: [1, 2, 3, 4] }, packshot: { contentHash, bbox: [1, 2, 3, 4] } }) as unknown as ExtractionRecord;

  // A guard on imageJobs itself: the assembler currently mints a separate product id for each printing (see the PDF
  // block above), so two sources of one product id do not reach it from a real import today.
  it("one job per product, from its first source in document order", () => {
    const jobs = imageJobs(
      [
        { productId: "a", groupId: "g1", pdfPageIndex: 0 },
        { productId: "b", groupId: "g2", pdfPageIndex: 0 },
        { productId: "a", groupId: "g3", pdfPageIndex: 4 },
      ],
      [rec("g1", "1".repeat(64)), rec("g2", "2".repeat(64)), rec("g3", "3".repeat(64))],
    );
    expect(jobs.map((j) => [j.productId, j.pageIndex, j.contentHash])).toEqual([
      ["a", 0, "1".repeat(64)],
      ["b", 0, "2".repeat(64)],
    ]);
  });

  it("only new products take the staged image; a logged decision overrides it; existing products are untouched", () => {
    const root = rootWithLog("imgstep-apply");
    // Synthetic fixture: the live log has no effective placeholder after the image hotfix, so log one in this temp root.
    appendPlaceholder(root, "synthetic-placeholder-product", "test: synthetic placeholder decision");
    const log = loadImageDecisions(root);
    const dec = [...log.decisions.values()];
    const ph = log.decisions.get("synthetic-placeholder-product")!;
    expect(ph.decision).toBe("placeholder");
    const rs = dec.find((x) => x.decision === "restore" && x.recipe?.method !== "v2" && restoreOk(x))!;
    const img = (q: Product["image"]["quality"]) => ({ src: "/products/old.webp", width: 400, height: 400, quality: q });
    const products = [
      { id: ph.productId, image: img("needs_review") },
      { id: rs.productId, image: img("needs_review") },
      { id: "brand-new", image: img(undefined) },
      { id: "existing", image: img("verified_clean") },
      { id: "no-result", image: img(undefined) },
    ] as Product[];
    const staged = { width: 300, height: 300, quality: "acceptable_source" as const };
    const res = { [ph.productId]: staged, [rs.productId]: staged, "brand-new": staged, existing: staged };
    const pub = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-imgstep-pub-"));
    dirs.push(pub);
    const dir = path.join(pub, "products", "v3", rs.productId, rs.masterSha256!.slice(0, 12));
    fs.mkdirSync(dir, { recursive: true });
    for (const s of [160, 320, 640]) fs.writeFileSync(path.join(dir, `${s}.webp`), "");

    const decided = applyStagedImages(products, new Set([ph.productId, rs.productId, "brand-new", "no-result"]), res, log, [pub]);
    const by = Object.fromEntries(products.map((p) => [p.id, p.image]));
    expect(by[ph.productId].quality).toBe("needs_review"); // a placeholder stays a placeholder after re-import
    expect(by[rs.productId]).toMatchObject({ src: `/products/v3/${rs.productId}/${rs.masterSha256!.slice(0, 12)}/320.webp`, quality: rs.quality });
    // staged acceptable_source is a proposal nobody has looked at: shown as a placeholder until a reviewed decision
    expect(by["brand-new"]).toMatchObject({ width: 300, quality: "needs_review" });
    expect(by.existing).toEqual(img("verified_clean"));
    expect(by["no-result"].quality).toBe("missing");
    expect(decided).toEqual({ [ph.productId]: "placeholder", [rs.productId]: `restore /products/v3/${rs.productId}/${rs.masterSha256!.slice(0, 12)}/` });
    for (const p of products) {
      const d = log.decisions.get(p.id);
      if (d) expect(decisionViolation(p, d)).toBeNull();
    }
  });

  it("an automatic candidate is never shown unreviewed: every staged state becomes needs_review (missing stays missing)", () => {
    const log = { file: null, decisions: new Map(), errors: [] };
    const qs = ["verified_clean", "acceptable_source", "needs_review", "missing"] as const;
    const products = qs.map((q) => ({ id: `p-${q}`, image: { src: "/products/x.webp", width: 1, height: 1 } })) as Product[];
    const res = Object.fromEntries(qs.map((q) => [`p-${q}`, { width: 300, height: 300, quality: q }]));
    expect(applyStagedImages(products, new Set(products.map((p) => p.id)), res, log, [])).toEqual({});
    expect(products.map((p) => p.image.quality)).toEqual(["needs_review", "needs_review", "needs_review", "missing"]);
  });

  it("an unreadable decision log stops staging instead of being ignored", () => {
    const log = { file: "x", decisions: new Map(), errors: ["decisions.jsonl line 9: bad"] };
    expect(() => applyStagedImages([], new Set(), {}, log, [])).toThrow(/image decision log unreadable/);
  });
});
