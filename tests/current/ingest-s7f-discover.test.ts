/** S7 final (Lead 2): no-network discovery, manual upload path, scheduler exit contract. Temp roots only. */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdapterNotConfigured } from "../../scripts/ingest/lib/adapters";
import { listVersions, readPointer } from "../../scripts/ingest/lib/dataset";
import { discover, inboxDir, LocalFolderAdapter, safePdfName, uploadPdf } from "../../scripts/ingest/lib/discover";
import { makeRoot, removeRoot } from "./helpers/ingestRoot";

const T = 120_000;
const PDF = (tag: string) => Buffer.from(`%PDF-1.7\n% ${tag}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`, "latin1");
let root: string;
let src: string;

beforeAll(() => {
  root = makeRoot("discover");
  src = fs.mkdtempSync(path.join(root, "downloads-"));
}, T);
afterAll(() => removeRoot(root));

describe("discover (read-only, scheduler-compatible)", () => {
  it("an empty or missing inbox is exit 0 and writes nothing", () => {
    const before = { versions: listVersions(root), pointer: readPointer(root) };
    const r = discover(root);
    expect(r).toMatchObject({ adapter: "local-folder", items: [], newCount: 0, exitCode: 0 });
    expect(fs.existsSync(path.join(root, ".ingest", "runs"))).toBe(false);
    expect({ versions: listVersions(root), pointer: readPointer(root) }).toEqual(before);
  }, T);

  it("network adapters refuse; unknown adapters refuse", () => {
    expect(() => discover(root, { adapter: "feed" })).toThrow(AdapterNotConfigured);
    expect(() => discover(root, { adapter: "authorized-source" })).toThrow(/never fetched/);
    expect(() => discover(root, { adapter: "spar.si" })).toThrow(AdapterNotConfigured);
  }, T);

  it("upload → discover reports a new edition (exit 3), a known edition as duplicate, and never runs the pipeline", () => {
    const a = path.join(src, "261209-1-Katalog_9926.pdf");
    fs.writeFileSync(a, PDF("new"));
    const up = uploadPdf(root, a);
    expect(up.status).toBe("added");
    expect(path.dirname(up.file)).toBe(path.resolve(inboxDir(root)));
    expect(uploadPdf(root, a).status).toBe("duplicate"); // same bytes again: nothing copied
    const r = discover(root);
    expect(r.items).toEqual([{ file: "261209-1-Katalog_9926.pdf", status: "new", catalogId: "spar-9926", reason: null }]);
    expect(r.exitCode).toBe(3);
    expect(r.next[0]).toMatch(/ingest .* --dry-run$/);
    expect(fs.existsSync(path.join(root, ".ingest", "runs"))).toBe(false);

    const b = path.join(src, "261007-2-Katalog_INTERSPAR_1426.pdf");
    fs.writeFileSync(b, PDF("known"));
    uploadPdf(root, b);
    const r2 = discover(root);
    expect(r2.items.find((i) => i.file.includes("INTERSPAR"))?.status).toBe("duplicate");
    expect(r2.exitCode).toBe(3);
  }, T);

  it("upload rejects a non-PDF, a truncated PDF, and never overwrites", () => {
    const html = path.join(src, "letak.pdf");
    fs.writeFileSync(html, "<!DOCTYPE html><title>Just a moment...</title>");
    expect(() => uploadPdf(root, html)).toThrow(/no %PDF- header/);
    const cut = path.join(src, "cut.pdf");
    fs.writeFileSync(cut, "%PDF-1.7\n1 0 obj<<>>");
    expect(() => uploadPdf(root, cut)).toThrow(/truncated/);
    const other = path.join(src, "other.pdf");
    fs.writeFileSync(other, PDF("different bytes"));
    expect(() => uploadPdf(root, other, { name: "261209-1-Katalog_9926.pdf" })).toThrow(/EEXIST/);
  }, T);

  it("a rejected file in the inbox makes discover exit 1", () => {
    fs.writeFileSync(path.join(inboxDir(root), "broken.pdf"), "not a pdf");
    expect(discover(root).exitCode).toBe(1);
    fs.rmSync(path.join(inboxDir(root), "broken.pdf"));
  }, T);
});

describe("safe names and folder listing", () => {
  it("strips path parts and unsafe characters", () => {
    expect(safePdfName("../../etc/passwd.pdf")).toBe("passwd.pdf");
    expect(safePdfName("..\\..\\x.PDF")).toBe("x.pdf");
    expect(safePdfName("Katalog Špar 49 (1).pdf")).toBe("Katalog_Spar_49_1_.pdf");
    expect(() => safePdfName("../.pdf")).toThrow();
  });

  it("LocalFolderAdapter lists only regular *.pdf files, sorted, not recursive", () => {
    const d = fs.mkdtempSync(path.join(root, "folder-"));
    fs.writeFileSync(path.join(d, "b.pdf"), "x");
    fs.writeFileSync(path.join(d, "a.PDF"), "x");
    fs.writeFileSync(path.join(d, "c.txt"), "x");
    fs.mkdirSync(path.join(d, "sub.pdf"));
    expect(new LocalFolderAdapter(d).discover().map((i) => (i.kind === "pdf" ? path.basename(i.file) : ""))).toEqual(["a.PDF", "b.pdf"]);
    expect(new LocalFolderAdapter(path.join(d, "missing")).discover()).toEqual([]);
  });
});
