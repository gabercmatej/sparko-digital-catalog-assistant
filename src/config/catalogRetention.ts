/**
 * TEMPORARY client-testing catalog retention policy (S6, 2026-12-07). Single source of truth; the runtime lives in
 * src/lib/catalogRetention.ts and every user-facing list (Home, grid, search, discounts, viewer, Moj katalog,
 * Chat V2) reads it from there. Never copy these ids elsewhere.
 *
 * While `enabled`:
 *  - only `retainedCatalogIds` are user-facing (all other catalogs stay resolvable by id, never listed; their page
 *    images and PDFs are not shipped in public/ (S7), so a legacy link shows "Katalog ni več na voljo");
 *  - their offers stay usable after the printed expiry, labelled with the printed validity (never "current");
 *  - after expiry the UI shows `notice` once (Chat: at most once per conversation).
 *
 * TURN OFF: set `enabled: false` here (or NEXT_PUBLIC_SPARKO_CATALOG_RETENTION=off at build time) and redeploy;
 * normal expiry behaviour returns (only offers valid on the real date are shopped).
 * The policy is inert for a dataset that contains none of the ids (e.g. the pinned V3.1 test/eval snapshot).
 */
export type CatalogRetentionConfig = {
  enabled: boolean;
  reason: string;
  retainedCatalogIds: readonly string[];
  notice: string;
  /**
   * S9 A4-01: agreed end of the temporary policy, "YYYY-MM-DD" (Ljubljana date), or null while undecided (U-01).
   * Read ONLY by `npm run release:check` (step r): null -> WARN, within 7 days -> WARN, passed -> FAIL. The runtime
   * never reads it, so it never changes what users see; turning the policy off is still `enabled: false`.
   */
  reviewBy: string | null;
};

export const CATALOG_RETENTION: CatalogRetentionConfig = {
  enabled: true,
  reason: "spar-client-testing",
  retainedCatalogIds: ["spar-4926", "specialitete-2026", "despar-koper-1926", "spar-4826"],
  notice: "Katalogi so na voljo za testiranje aplikacije. Veljavnost ponudb je navedena v posameznem katalogu.",
  reviewBy: null, // U-01: user decision pending (A4-02). Set a date here once agreed with the client.
};
