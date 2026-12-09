/**
 * Durable per-account profile storage.
 *
 * One JSON string per account at `sparko:v2:pers:{accountId}:profile` (the account store's own prefix). Writes
 * are an atomic compare-and-set on the profile's `v` field using the same EVAL script as the chat-v2 session
 * store, so concurrent events (two tabs, a beacon racing a fetch) can never overwrite each other: the loser
 * re-reads and re-applies. The key has a sliding inactivity TTL (RETENTION_DAYS, refreshed on every write) capped by
 * an absolute ceiling (MAX_PROFILE_AGE_DAYS from consentAt), and a short TTL once disabled; deleting all
 * personalization is a single DEL (see keys.ts).
 */
import { serverNow } from "@/lib/clock";
import { getStore, type Store } from "@/lib/auth/store";
import { CAS_SCRIPT } from "@/lib/assistant/v2/sessionStoreUpstash";
import { isPersonalizationAvailable } from "./flag";
import { compactToFit } from "./learn";
import { assertAccountId, profileKey } from "./keys";
import { isProfile, newProfile, type Profile } from "./schema";

/** Sliding inactivity TTL, re-armed on every write of an enabled profile. */
export const RETENTION_DAYS = 180;
/** Absolute ceiling from `consentAt`: older profiles are deleted on load / write and re-consent is required. */
export const MAX_PROFILE_AGE_DAYS = 365;
/** TTL of a disabled (opted-out) profile, which keeps only non-sensitive explicit settings. */
export const DISABLED_RETENTION_DAYS = 30;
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
  load(accountId: string, now?: Date): Promise<Profile | null>;
  /** Read-modify-write with retries. `fn` mutates a working copy; return false to skip the write. */
  update(accountId: string, now: Date, fn: (p: Profile) => boolean | void): Promise<Profile>;
  remove(accountId: string): Promise<void>;
};

const keyOf = profileKey;

const DAY_S = 86_400;

/** True when the profile is past its absolute ceiling (consentAt + MAX_PROFILE_AGE_DAYS). */
export function isPastMaxAge(p: Pick<Profile, "consentAt">, now: Date): boolean {
  if (!p.consentAt) return false;
  const t = Date.parse(p.consentAt);
  return Number.isFinite(t) && now.getTime() > t + MAX_PROFILE_AGE_DAYS * DAY_S * 1000;
}

/** TTL in seconds for a write: min(180 d, remaining absolute lifetime), at least 1 s; 30 d when disabled. */
export function ttlSecondsFor(p: Pick<Profile, "enabled" | "consentAt">, now: Date): number {
  if (!p.enabled) return DISABLED_RETENTION_DAYS * DAY_S;
  let ttl = RETENTION_DAYS * DAY_S;
  const t = p.consentAt ? Date.parse(p.consentAt) : NaN;
  if (Number.isFinite(t)) ttl = Math.min(ttl, Math.floor((t + MAX_PROFILE_AGE_DAYS * DAY_S * 1000 - now.getTime()) / 1000));
  return Math.max(1, ttl);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function profileRepo(store: Store): ProfileRepo {
  /** `corrupt` = a value exists but is not a valid v1 profile for this account (it is replaced on the next write). */
  const read = async (accountId: string, now: Date): Promise<{ profile: Profile | null; corrupt: boolean }> => {
    assertAccountId(accountId);
    const raw = await store.run("GET", keyOf(store, accountId));
    if (typeof raw !== "string") return { profile: null, corrupt: false };
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isProfile(parsed, accountId)) return { profile: null, corrupt: true };
      if (isPastMaxAge(parsed, now)) {
        // Absolute ceiling reached: delete and treat as absent (re-consent required).
        await store.run("DEL", keyOf(store, accountId));
        return { profile: null, corrupt: false };
      }
      return { profile: parsed, corrupt: false };
    } catch {
      return { profile: null, corrupt: true };
    }
  };
  const load = async (accountId: string, now: Date = serverNow()) => (await read(accountId, now)).profile;
  return {
    load,
    async update(accountId, now, fn) {
      assertAccountId(accountId);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const { profile: current, corrupt } = await read(accountId, now);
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
        const res = await store.run("EVAL", CAS_SCRIPT, 1, keyOf(store, accountId), expected === null ? "" : expected, json, ttlSecondsFor(work, now));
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
