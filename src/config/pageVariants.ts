/**
 * Catalogs whose leaflet pages also exist at 800 px (public/catalog/<id>/pages-800/, made by
 * scripts/perf/page-variants.mjs). The page viewer offers both widths via srcset/sizes (S7 R4 #3); a catalog
 * missing here simply serves its single 1400 px image. tests/current/page-variants.test.ts checks every page
 * of every listed catalog has its variant, so a re-ingested catalog fails the suite until the script is re-run.
 */
export const PAGE_VARIANT_WIDTH = 800;

export const PAGE_VARIANT_CATALOGS: ReadonlySet<string> = new Set([
  "despar-koper-1926",
  "spar-4826",
  "spar-4926",
  "specialitete-2026",
]);

const PAGE_PATH = /^\/catalog\/([^/]+)\/pages\/([^/]+\.webp)$/;

/** The 800 px variant URL of a page image, or null when the catalog has none. */
export function pageVariantSrc(src: string): string | null {
  const m = PAGE_PATH.exec(src);
  if (!m || !PAGE_VARIANT_CATALOGS.has(m[1])) return null;
  return `/catalog/${m[1]}/pages-${PAGE_VARIANT_WIDTH}/${m[2]}`;
}

/** srcset for a page image of the given intrinsic width ("…/pages-800/p.webp 800w, …/pages/p.webp 1400w"), or undefined. */
export function pageSrcSet(image: { src: string; width: number }): string | undefined {
  const small = pageVariantSrc(image.src);
  return small ? `${small} ${PAGE_VARIANT_WIDTH}w, ${image.src} ${image.width}w` : undefined;
}
