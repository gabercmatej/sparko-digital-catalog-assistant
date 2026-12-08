/**
 * Durable per-account profile storage.
 *
 * One JSON string per account at `sparko:v2:pers:{accountId}:profile` (the account store's own prefix). Writes
 * are an atomic compare-and-set on the profile's `v` field using the same EVAL script as the chat-v2 session
 * store, so concurrent events (two tabs, a beacon racing a fetch) can never overwrite each other: the loser
 * re-reads and re-applies. The key has an inactivity TTL (RETENTION_DAYS, refreshed on every write); deleting
 * all personalization is a single DEL.
 */
import { getStore, type Store } from "@/lib/auth/store";
import { CAS_SCRIPT } from "@/lib/assistant/v2/sessionStoreUpstash";
import { isPersonalizationAvailable } from "./flag";
import { compactToFit } from "./learn";
import { isProfile, newProfile, type Profile } from "./schema";

export const RETENTION_DAYS = 180;
/** Hard size bound of one profile; the weakest inferred preferences are evicted to stay below it. */
export const MAX_PROFILE_BYTES = 48 * 1024;
const MAX_ATTEMPTS = 6;

export class PersonalizationConflictError extends Error {
  constructor() {
    super("personalization profile update conflict");
    this.name = "PersonalizationConflictError";
  }
}

export type ProfileRepo = {
  load(accountId: string): Promise<Profile | null>;
  /** Read-modify-write with retries. `fn` mutates a working copy; return false to skip the write. */
  update(accountId: string, now: Date, fn: (p: Profile) => boolean | void): Promise<Profile>;
  remove(accountId: string): Promise<void>;
};

const keyOf = (store: Store, accountId: string) => store.key("pers", accountId, "profile");

function assertAccountId(accountId: string) {
  if (!/^[\w-]{1,64}$/.test(accountId)) throw new Error("invalid account id");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function profileRepo(store: Store): ProfileRepo {
  /** `corrupt` = a value exists but is not a valid v1 profile for this account (it is replaced on the next write). */
  const read = async (accountId: string): Promise<{ profile: Profile | null; corrupt: boolean }> => {
    assertAccountId(accountId);
    const raw = await store.run("GET", keyOf(store, accountId));
    if (typeof raw !== "string") return { profile: null, corrupt: false };
    try {
      const parsed: unknown = JSON.parse(raw);
      return isProfile(parsed, accountId) ? { profile: parsed, corrupt: false } : { profile: null, corrupt: true };
    } catch {
      return { profile: null, corrupt: true };
    }
  };
  const load = async (accountId: string) => (await read(accountId)).profile;
  return {
    load,
    async update(accountId, now, fn) {
      assertAccountId(accountId);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const { profile: current, corrupt } = await read(accountId);
        if (corrupt) {
          // Unreadable data is never merged: drop it and start a fresh (disabled) profile.
          await store.run("DEL", keyOf(store, accountId));
          continue;
        }
        const expected = current ? current.v : null;
        const work: Profile = current ? structuredClone(current) : newProfile(accountId, now);
        if (fn(work) === false) return current ?? work;
        work.v = (expected ?? 0) + 1;
        const json = compactToFit(work, now, MAX_PROFILE_BYTES);
        if (json === null) throw new Error("personalization profile too large");
        const res = await store.run("EVAL", CAS_SCRIPT, 1, keyOf(store, accountId), expected === null ? "" : expected, json, RETENTION_DAYS * 86_400);
        if (Number(res) === 1) return work;
        await sleep(5 + Math.floor(Math.random() * 20 * (attempt + 1)));
      }
      throw new PersonalizationConflictError();
    },
    async remove(accountId) {
      assertAccountId(accountId);
      await store.run("DEL", keyOf(store, accountId));
    },
  };
}

/**
 * The production repo, or null when the durable store is not configured or the feature switch is OFF.
 * `ignoreSwitch` is only for deletion, which must work even after the feature was turned off.
 */
export function defaultRepo(opts: { ignoreSwitch?: boolean } = {}): ProfileRepo | null {
  if (!opts.ignoreSwitch && !isPersonalizationAvailable()) return null;
  const store = getStore();
  return store ? profileRepo(store) : null;
}
