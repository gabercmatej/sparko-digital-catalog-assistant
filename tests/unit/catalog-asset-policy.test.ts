import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { catalogAssetFindings, existsExactCase } from "@/lib/catalog/assetPolicy";
import { isUserFacingCatalog } from "@/lib/catalogRetention";
import historical from "@/data/historical.json";

let dir: string;
const write = (rel: string) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "x");
};
const catalog = (id: string) => ({
  id,
  pdfUrl: `/catalog/${id}/katalog.pdf`,
  cover: { src: `/catalog/${id}/cover.webp` },
  pages: [{ pdfPageNumber: 1, image: { src: `/catalog/${id}/p1.webp` }, thumb: { src: `/catalog/${id}/t1.webp` } }],
});

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-assets-"));
  // Only the page files exist; the PDF is gone (as after removing a catalog's PDF from public/).
  for (const id of ["shown", "hidden"]) {
    write(`catalog/${id}/cover.webp`);
    write(`catalog/${id}/p1.webp`);
    write(`catalog/${id}/t1.webp`);
  }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("catalog asset policy", () => {
  it("a catalog that is not user-facing with a missing PDF yields no error, only a note", () => {
    const f = catalogAssetFindings(catalog("hidden"), { publicDir: dir, userFacing: false, label: "historical catalog hidden" });
    expect(f.filter((x) => x.level === "error")).toEqual([]);
    expect(f).toEqual([{ level: "note", message: expect.stringContaining("pdfUrl missing") }]);
  });

  it("a user-facing catalog with a missing PDF is an error", () => {
    const f = catalogAssetFindings(catalog("shown"), { publicDir: dir, userFacing: true, label: "catalog shown" });
    expect(f).toEqual([{ level: "error", message: "catalog shown: pdfUrl missing: /catalog/shown/katalog.pdf" }]);
  });

  it("page images and thumbs follow the same rule; complete assets yield nothing", () => {
    const gone = { ...catalog("gone"), pdfUrl: "/catalog/shown/katalog.pdf" };
    write("catalog/shown/katalog.pdf");
    expect(catalogAssetFindings(catalog("shown"), { publicDir: dir, userFacing: true, label: "c" })).toEqual([]);
    const shown = catalogAssetFindings(gone, { publicDir: dir, userFacing: true, label: "c" });
    expect(shown.map((x) => x.level)).toEqual(["error", "error", "error"]);
    const hidden = catalogAssetFindings(gone, { publicDir: dir, userFacing: false, label: "c" });
    expect(hidden.map((x) => x.level)).toEqual(["note", "note", "note"]);
  });

  it("existence is checked with exact case", () => {
    expect(existsExactCase(dir, "/catalog/shown/cover.webp")).toBe(true);
    expect(existsExactCase(dir, "/catalog/shown/Cover.webp")).toBe(false);
  });

  it("historical catalogs are never user-facing under the retention runtime (their files are optional)", () => {
    for (const c of (historical as { catalogs: { id: string }[] }).catalogs) expect(isUserFacingCatalog(c.id)).toBe(false);
  });
});
