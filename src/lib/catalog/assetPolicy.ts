/**
 * Which catalog asset files the data validator requires (scripts/validate-data.ts).
 *
 * A catalog's PDF, cover and page images / thumbs are REQUIRED only while the catalog is user-facing under the
 * retention policy (src/lib/catalogRetention.ts decides; this module never lists catalog ids). Any other catalog
 * (historical, or a catalog.json catalog the active policy does not retain) may have its files removed from public/:
 * the viewer then says "Katalog ni več na voljo", and a missing file is only a note.
 * Product packshots are not covered here: they stay required for every product a saved item or search can render.
 */
import fs from "node:fs";
import path from "node:path";

export type AssetFinding = { level: "error" | "note"; message: string };

/** The asset paths of one catalog (public-relative, leading "/"). Historical catalogs may carry only some of them. */
export type CatalogAssetPaths = {
  id: string;
  pdfUrl: string;
  cover?: { src: string } | null;
  pages?: readonly { pdfPageNumber: number; image: { src: string }; thumb: { src: string } }[];
};

/** Exists with exact case on every path segment under `publicDir` (Vercel is case-sensitive). */
export function existsExactCase(publicDir: string, publicPath: string): boolean {
  const parts = publicPath.replace(/^\//, "").split("/");
  let dir = publicDir;
  for (const part of parts) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    if (!fs.readdirSync(dir).includes(part)) return false;
    dir = path.join(dir, part);
  }
  return true;
}

/**
 * Missing asset files of one catalog: errors when it is user-facing, notes otherwise.
 * `label` prefixes the messages ("catalog spar-4926", "historical catalog spar-4126").
 */
export function catalogAssetFindings(
  c: CatalogAssetPaths,
  opts: { publicDir: string; userFacing: boolean; label: string },
): AssetFinding[] {
  const level: AssetFinding["level"] = opts.userFacing ? "error" : "note";
  const out: AssetFinding[] = [];
  const need = (what: string, src: string) => {
    if (!existsExactCase(opts.publicDir, src)) out.push({ level, message: `${opts.label}: ${what} missing: ${src}${opts.userFacing ? "" : " (not user-facing)"}` });
  };
  need("pdfUrl", c.pdfUrl);
  if (c.cover) need("cover", c.cover.src);
  for (const p of c.pages ?? []) {
    need(`page ${p.pdfPageNumber} image`, p.image.src);
    need(`page ${p.pdfPageNumber} thumb`, p.thumb.src);
  }
  return out;
}
