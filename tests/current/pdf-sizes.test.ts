import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PDF_BYTES, pdfSizeLabel } from "@/config/pdfSizes";
import { userFacingCatalogs } from "@/lib/catalogRetention";

describe("PDF size shown before download (S7 R4 #3)", () => {
  it("every user-facing catalog's PDF has its exact on-disk size in PDF_BYTES", () => {
    const ids = userFacingCatalogs().map((c) => c.id).sort();
    expect(Object.keys(PDF_BYTES).sort()).toEqual(ids);
    for (const id of ids) expect(statSync(join(process.cwd(), "public", "catalog", id, "katalog.pdf")).size, id).toBe(PDF_BYTES[id]);
  });
  it("formats sizes in Slovenian", () => {
    expect(pdfSizeLabel("spar-4926")).toBe("45 MB");
    expect(pdfSizeLabel("despar-koper-1926")).toBe("4,0 MB");
    expect(pdfSizeLabel("nope")).toBeNull();
  });
});
