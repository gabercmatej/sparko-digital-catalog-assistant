/**
 * Byte size of each user-facing catalog's original PDF (public/catalog/<id>/katalog.pdf), shown before download
 * (S7 R4 #3: no PDF over 20 MB without its size). Checked against the files on disk by
 * tests/current/pdf-sizes.test.ts, so a new or re-downloaded PDF fails the suite until this map is updated.
 */
export const PDF_BYTES: Readonly<Record<string, number>> = {
  "despar-koper-1926": 4022581,
  "spar-4826": 32600899,
  "spar-4926": 45045754,
  "specialitete-2026": 16297842,
};

/** "45 MB" / "4,0 MB" (Slovenian decimal comma), or null when the size is unknown. */
export function pdfSizeLabel(catalogId: string): string | null {
  const b = PDF_BYTES[catalogId];
  if (!b) return null;
  const mb = b / 1_000_000;
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace(".", ",")} MB`;
}
