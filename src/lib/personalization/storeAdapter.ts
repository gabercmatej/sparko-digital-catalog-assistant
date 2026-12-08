/**
 * Preferred store (C3): owned by Lead 4 (`src/lib/stores/preferred.ts`, key `sparko:v2:pref:{accountId}:store`).
 * Personalization only READS it and never stores a copy. Wired at S7 final integration (the Lead 3 stub returned
 * null). While NEXT_PUBLIC_SPARKO_STORE_FINDER is off the preference cannot be set or read through the API
 * (`/api/stores/preferred` is 404), so personalization ignores any key left over and returns null as before.
 * Errors propagate; callers treat them as "no preferred store".
 */
import { isStoreFinderEnabled } from "@/lib/features";
import { getPreferredStoreId } from "@/lib/stores/preferred";

export type AccountRef = { id: string };

export async function getPreferredStoreIdForPersonalization(account: AccountRef): Promise<string | null> {
  if (!isStoreFinderEnabled()) return null;
  return (await getPreferredStoreId(account)) ?? null;
}
