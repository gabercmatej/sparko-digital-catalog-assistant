/**
 * S7 FINAL catalog automation: edition identification from SPAR file names, the PDF integrity gate (untrusted
 * input), batch planning (duplicates within a batch and against the published version, id collisions) and the
 * quality report / review page of a run. Temp roots only (makeRoot); no extractor is spawned here.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkPdf, collectPdfs, MAX_PDF_BYTES, planBatch } from "../../scripts/ingest/lib/batch";
import { identifyEdition } from "../../scripts/ingest/lib/editions";
import { readPointer } from "../../scripts/ingest/lib/dataset";
import { sha256 } from "../../scripts/ingest/lib/fsutil";
import { runsDir } from "../../scripts/ingest/lib/paths";
import { makeRoot, removeRoot } from "./helpers/ingestRoot";

const roots: string[] = [];
const tmp = (label: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `sparko-batch-${label}-`));
  roots.push(d);
  return d;
};
afterAll(() => roots.forEach(removeRoot));

const pdfBytes = (tag: string) => Buffer.from(`%PDF-1.7\n% ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`, "latin1");

describe("identifyEdition", () => {
  it.each([
    ["261202-1-Katalog_4926.pdf", "spar-4926", "spar", null],
    ["261021-2-Katalog_INTERSPAR_1526.pdf", "interspar-1526", "interspar", null],
    ["261021-3-Katalog_DESPAR_plant_KOPER_1626.pdf", "despar-koper-1626", "despar-koper", "DESPAR Koper"],
    ["261202-3-Katalog_DESPAR_planet_Koper_1926.pdf", "despar-koper-1926", "despar-koper", "DESPAR Koper"],
    ["261028-2-Katalog_MEGA_SPAR_prihranki_0826.pdf", "mega-spar-0826", "mega-spar", null],
    ["261028-3-SPAR_online_katalog_4426.pdf", "spar-online-4426", "spar-online", null],
    ["261202-2-Katalog_Specialitet_2026.pdf", "specialitete-2026", "specialitete", null],
  ])("%s -> %s", (file, id, family, store) => {
    const e = identifyEdition(file)!;
    expect(e).toMatchObject({ catalogId: id, family, storeScope: store, confidence: "known" });
  });

  it("the date prefix is a publication hint only; an impossible date is dropped", () => {
    expect(identifyEdition("261202-1-Katalog_4926.pdf")).toMatchObject({ publishedHint: "2026-12-02", batchIndex: 1 });
    expect(identifyEdition("261340-1-Katalog_4926.pdf")).toMatchObject({ catalogId: "spar-4926", publishedHint: null });
  });

  it("themed names are generic (flagged for a check); unknown names are null unless overridden", () => {
    expect(identifyEdition("261101-1-Katalog_Bozicni_2026.pdf")).toMatchObject({ catalogId: "bozicni-2026", confidence: "generic" });
    expect(identifyEdition("katalog.pdf")).toBeNull();
    expect(identifyEdition("katalog.pdf", "despar-koper-1926")).toMatchObject({ catalogId: "despar-koper-1926", confidence: "override" });
    expect(() => identifyEdition("katalog.pdf", "../etc")).toThrow(/lowercase/);
    expect(() => identifyEdition("katalog.pdf", "Spar 49")).toThrow(/lowercase/);
  });
});

describe("checkPdf (untrusted input gate)", () => {
  it("accepts a structurally plausible PDF and refuses everything else before parsing", () => {
    const d = tmp("chk");
    const ok = path.join(d, "ok.pdf");
    fs.writeFileSync(ok, pdfBytes("ok"));
    expect(checkPdf(ok)).toMatchObject({ ok: true, problems: [] });

    const html = path.join(d, "html.pdf");
    fs.writeFileSync(html, "<html>403 Forbidden</html>");
    expect(checkPdf(html).problems.join()).toMatch(/no %PDF- header/);

    const cut = path.join(d, "cut.pdf");
    fs.writeFileSync(cut, pdfBytes("cut").subarray(0, 30));
    expect(checkPdf(cut).problems.join()).toMatch(/no %%EOF/);

    const empty = path.join(d, "empty.pdf");
    fs.writeFileSync(empty, "");
    expect(checkPdf(empty)).toMatchObject({ ok: false, problems: ["empty file"] });

    expect(checkPdf(path.join(d, "missing.pdf"))).toMatchObject({ ok: false, problems: ["file not found"] });
    expect(checkPdf(d)).toMatchObject({ ok: false, problems: ["not a regular file"] });

    const big = path.join(d, "big.pdf");
    const fd = fs.openSync(big, "w");
    fs.writeSync(fd, "%PDF-1.7\n");
    fs.ftruncateSync(fd, MAX_PDF_BYTES + 1);
    fs.closeSync(fd);
    expect(checkPdf(big).problems.join()).toMatch(/over the 200 MB limit/);
  });

  it("does not follow symbolic links", () => {
    const d = tmp("lnk");
    const target = path.join(d, "real.pdf");
    fs.writeFileSync(target, pdfBytes("real"));
    const link = path.join(d, "link.pdf");
    try {
      fs.symlinkSync(target, link, "file");
    } catch {
      return; // no symlink privilege on this Windows account: nothing to test
    }
    expect(checkPdf(link)).toMatchObject({ ok: false, problems: ["symbolic links are not followed"] });
  });

  it("collectPdfs takes *.pdf directly in a folder, sorted, not recursive", () => {
    const d = tmp("col");
    fs.writeFileSync(path.join(d, "b.pdf"), pdfBytes("b"));
    fs.writeFileSync(path.join(d, "A.PDF"), pdfBytes("a"));
    fs.writeFileSync(path.join(d, "notes.txt"), "x");
    fs.mkdirSync(path.join(d, "sub"));
    fs.writeFileSync(path.join(d, "sub", "c.pdf"), pdfBytes("c"));
    expect(collectPdfs(d).map((f) => path.basename(f))).toEqual(["A.PDF", "b.pdf"]);
    expect(() => collectPdfs(path.join(d, "sub", "nope"))).toThrow(/not found/);
    expect(() => collectPdfs(path.join(d, "empty-dir-" + (fs.mkdirSync(path.join(d, "empty-dir-x")), "x")))).toThrow(/no \.pdf/);
  });
});

describe("planBatch", () => {
  it("classifies new, duplicate (same bytes / already published) and rejected files", () => {
    const root = makeRoot("plan");
    roots.push(root);
    const inbox = path.join(root, "inbox");
    fs.mkdirSync(inbox);
    fs.writeFileSync(path.join(inbox, "261209-1-Katalog_5026.pdf"), pdfBytes("5026"));
    fs.writeFileSync(path.join(inbox, "261210-1-Katalog_5026.pdf"), pdfBytes("5026")); // same bytes, re-downloaded a day later
    fs.writeFileSync(path.join(inbox, "261209-2-Katalog_INTERSPAR_1626.pdf"), pdfBytes("i1626"));
    fs.writeFileSync(path.join(inbox, "261209-3-Katalog_INTERSPAR_1626.pdf"), pdfBytes("i1626-other")); // id collision
    fs.writeFileSync(path.join(inbox, "scan.pdf"), pdfBytes("scan")); // unknown edition
    fs.writeFileSync(path.join(inbox, "261007-2-Katalog_INTERSPAR_1426.pdf"), pdfBytes("i1426")); // edition already published (pre-S7, no checksum)
    fs.writeFileSync(path.join(inbox, "261209-4-Katalog_4726.pdf"), "<html>blocked</html>"); // not a PDF
    const items = planBatch(root, inbox);
    const by = Object.fromEntries(items.map((i) => [path.basename(i.file), i]));
    expect(items.map((i) => path.basename(i.file))).toEqual([...fs.readdirSync(inbox)].sort());
    expect(by["261209-1-Katalog_5026.pdf"]).toMatchObject({ status: "new", edition: { catalogId: "spar-5026" }, sha256: sha256(pdfBytes("5026")) });
    expect(by["261210-1-Katalog_5026.pdf"]).toMatchObject({ status: "duplicate" });
    expect(by["261210-1-Katalog_5026.pdf"].reason).toMatch(/same bytes as 261209-1-Katalog_5026.pdf/);
    expect(by["261209-2-Katalog_INTERSPAR_1626.pdf"].status).toBe("new");
    expect(by["261209-3-Katalog_INTERSPAR_1626.pdf"]).toMatchObject({ status: "rejected" });
    expect(by["261209-3-Katalog_INTERSPAR_1626.pdf"].reason).toMatch(/different bytes/);
    expect(by["261007-2-Katalog_INTERSPAR_1426.pdf"]).toMatchObject({ status: "duplicate" });
    expect(by["261007-2-Katalog_INTERSPAR_1426.pdf"].reason).toMatch(/interspar-1426 is already in .*no checksum on record/);
    expect(by["scan.pdf"]).toMatchObject({ status: "rejected" });
    expect(by["scan.pdf"].reason).toMatch(/--catalog-id/);
    expect(by["261209-4-Katalog_4726.pdf"].reason).toMatch(/no %PDF- header/);
  });

  it("refuses --catalog-id for a folder (ambiguous) and accepts it for one file", () => {
    const d = tmp("cid");
    const root = makeRoot("cid");
    roots.push(root);
    fs.writeFileSync(path.join(d, "katalog.pdf"), pdfBytes("k"));
    fs.writeFileSync(path.join(d, "other.pdf"), pdfBytes("o"));
    expect(() => planBatch(root, d, { catalogId: "spar-9999" })).toThrow(/catalog-id/);
    const [one] = planBatch(root, path.join(d, "katalog.pdf"), { catalogId: "spar-9999" });
    expect(one).toMatchObject({ status: "new", edition: { catalogId: "spar-9999", confidence: "override" } });
  });

  it("earlier runs of the same bytes: a live candidate or a finished dry run is a duplicate; failed, stale or gone ones proceed", () => {
    const root = makeRoot("prior");
    roots.push(root);
    const current = readPointer(root)!.current;
    const pdf = path.join(tmp("prior-in"), "261209-1-Katalog_5026.pdf");
    fs.writeFileSync(pdf, pdfBytes("prior"));
    const sha = sha256(pdfBytes("prior"));
    const fake = (runId: string, s: { status: string; dryRun: boolean; base: string | null; version?: string; catalogId?: string }) => {
      const dir = path.join(runsDir(root), runId);
      fs.mkdirSync(dir, { recursive: true });
      const steps = {
        checksum: { output: { pdfSha256: sha, catalogId: s.catalogId ?? "spar-5026" } },
        assemble: { output: s.version ? { version: s.version } : null },
      };
      fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ runId, status: s.status, options: { dryRun: s.dryRun }, base: s.base, createdAt: runId, steps }));
    };
    const plan = (o: { dryRun?: boolean; catalogId?: string } = {}) => planBatch(root, pdf, o)[0];

    fake("r-000000000001", { status: "failed", dryRun: false, base: current }); // interrupted: resume
    fake("r-000000000002", { status: "done", dryRun: false, base: current, version: "20990101-000000000000" }); // version gone
    fake("r-000000000003", { status: "done", dryRun: false, base: "20000101-000000000000", version: current }); // older base
    expect(plan()).toMatchObject({ status: "new" });
    expect(plan().priorRuns).toHaveLength(3);

    fake("r-000000000004", { status: "done", dryRun: true, base: current, catalogId: "spar-5026" });
    expect(plan()).toMatchObject({ status: "new" }); // a dry run leads to the real run
    expect(plan({ dryRun: true })).toMatchObject({ status: "duplicate", reason: expect.stringMatching(/already dry-run as r-000000000004/) });
    expect(plan({ dryRun: true, catalogId: "spar-9999" })).toMatchObject({ status: "new" });

    fake("r-000000000005", { status: "done", dryRun: false, base: current, version: current, catalogId: "spar-9999" });
    for (const o of [{}, { dryRun: true }, { catalogId: "spar-7777" }]) {
      const it = plan(o);
      expect(it.status).toBe("duplicate"); // same bytes under any catalog id: continue with the candidate
      expect(it.reason).toMatch(new RegExp(`already ingested by r-000000000005 into candidate ${current}`));
    }
  });
});
