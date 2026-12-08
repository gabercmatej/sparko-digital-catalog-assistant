/**
 * Preferred store (C3): owned by Lead 4 (`src/lib/stores/index.ts`, key `sparko:v2:pref:{accountId}:store`).
 * Personalization only READS it and never stores a copy. Until Lead 4's module is merged this stub returns null
 * (no store preference known); at merge, replace the body with:
 *   `import { getPreferredStoreId as lead4 } from "@/lib/stores"; return (await lead4(account)) ?? null;`
 * See handover/s7-final/REQUESTS.md (Lead 3 → Lead 4).
 */
export type AccountRef = { id: string };

export async function getPreferredStoreIdForPersonalization(account: AccountRef): Promise<string | null> {
  void account;
  return null;
}
