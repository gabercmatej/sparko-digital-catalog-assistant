/**
 * Global kill switch for personalization (C5: flags default OFF). Client-safe.
 *
 * NEXT_PUBLIC_SPARKO_PERSONALIZATION: ON only for "on", "1", "true", "yes" (any case). Inlined at build time like
 * the other NEXT_PUBLIC flags (src/lib/features.ts), read inside a function so tests can vi.stubEnv it.
 *
 * OFF (default): no personalization UI, the /api/personalization routes answer 404, nothing is learned or read
 * (the default repo is null, so every C4 function degrades to the non-personalized behaviour). Deleting data
 * still works while OFF (deleteAllPersonalization ignores the switch).
 * ON: each user still decides for themselves; the per-user setting is also OFF until they opt in.
 */
const ON = new Set(["on", "1", "true", "yes"]);

export function isPersonalizationAvailable(): boolean {
  return ON.has((process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION ?? "").trim().toLowerCase());
}
