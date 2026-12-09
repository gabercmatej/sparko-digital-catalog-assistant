/**
 * Every per-account key personalization (or the preferred store it reads) writes, and the single erase.
 * Found by grepping src for store.key( calls (S8): only these two keys carry per-account personalization data.
 *   - `pers:{id}:profile`  the profile JSON (src/lib/personalization/store.ts)
 *   - `pref:{id}:store`    the preferred store id (src/lib/stores/preferred.ts)
 * There are no per-account personalization metrics keys. Chat-session (`state`) and quota keys are not
 * personalization data and are owned by their own features.
 */
import type { Store } from "@/lib/auth/store";

export function assertAccountId(accountId: string): void {
  if (typeof accountId !== "string" || !/^[\w-]{1,64}$/.test(accountId)) throw new Error("invalid account id");
}

export const profileKey = (store: Store, accountId: string): string => store.key("pers", accountId, "profile");

export function personalizationKeys(store: Store, accountId: string): string[] {
  assertAccountId(accountId);
  return [profileKey(store, accountId), store.key("pref", accountId, "store")];
}

/** One DEL of all per-account personalization keys. Returns the number of keys that existed. */
export async function erasePersonalization(store: Store, accountId: string): Promise<number> {
  const n = await store.run("DEL", ...personalizationKeys(store, accountId));
  return typeof n === "number" ? n : 0;
}
