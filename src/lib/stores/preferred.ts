/**
 * Preferred store (CONTRACTS C3/C4): an explicit per-account setting, independent of the personalization opt-in.
 * Persists ONLY the store ID under `sparko:v2:pref:{accountId}:store` (prefix from SPARKO_STORE_PREFIX). Never the
 * user's coordinates. Lead 3 only READS it (getPreferredStoreId).
 *
 * Server-side (uses the Upstash auth store). Tests inject `createMemoryPreferenceKv()`.
 */
import { getStore as getKvStore, type Store } from "@/lib/auth/store";
import { RETENTION_DAYS } from "@/lib/personalization/store";
import { getStore as getStoreRecord } from "./repository";
import { storeIdSchema } from "./schema";

export type AccountRef = { id: string } | string;

/**
 * A-09: the key expires with the same inactivity retention as the personalization profile (RETENTION_DAYS, 180 d),
 * refreshed on every write. "Delete all personalization data" also deletes it (deleteAllPersonalization).
 */
export const PREFERRED_STORE_TTL_SECONDS = RETENTION_DAYS * 86_400;

export type PreferenceKv = {
  key: (accountId: string) => string;
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  del: (key: string) => Promise<void>;
};

export class PreferredStoreError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_account" | "unknown_store" | "unavailable",
  ) {
    super(message);
    this.name = "PreferredStoreError";
  }
}

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,128}$/;

function accountIdOf(account: AccountRef): string {
  const id = typeof account === "string" ? account : account?.id;
  if (typeof id !== "string" || !ACCOUNT_RE.test(id)) throw new PreferredStoreError("invalid account id", "invalid_account");
  return id;
}

export function kvFromAuthStore(store: Store): PreferenceKv {
  return {
    key: (accountId) => store.key("pref", accountId, "store"),
    get: async (k) => {
      const v = await store.run("GET", k);
      return typeof v === "string" ? v : null;
    },
    set: async (k, v) => {
      await store.run("SET", k, v, "EX", PREFERRED_STORE_TTL_SECONDS);
    },
    del: async (k) => {
      await store.run("DEL", k);
    },
  };
}

/** In-memory KV for tests and local dev (never used implicitly in production). */
export function createMemoryPreferenceKv(prefix = "sparko:v2:"): PreferenceKv & { dump: () => Map<string, string> } {
  const m = new Map<string, string>();
  return {
    key: (accountId) => `${prefix}pref:${accountId}:store`,
    get: async (k) => m.get(k) ?? null,
    set: async (k, v) => void m.set(k, v),
    del: async (k) => void m.delete(k),
    dump: () => new Map(m),
  };
}

export function defaultPreferenceKv(): PreferenceKv {
  const store = getKvStore();
  if (!store) throw new PreferredStoreError("preference store not configured", "unavailable");
  return kvFromAuthStore(store);
}

/**
 * The account's preferred store ID, or null. A stored ID that is no longer in the verified repository (or inactive)
 * reads as null, so callers never act on a stale store.
 */
export async function getPreferredStoreId(account: AccountRef, kv: PreferenceKv = defaultPreferenceKv()): Promise<string | null> {
  const id = await kv.get(kv.key(accountIdOf(account)));
  if (!id) return null;
  const rec = getStoreRecord(id);
  return rec && rec.active ? id : null;
}

/** Sets (or with null clears) the preferred store. Only IDs of active records in the repository are accepted. */
export async function setPreferredStoreId(account: AccountRef, storeId: string | null, kv: PreferenceKv = defaultPreferenceKv()): Promise<void> {
  const key = kv.key(accountIdOf(account));
  if (storeId === null) return kv.del(key);
  const parsed = storeIdSchema.safeParse(storeId);
  const rec = parsed.success ? getStoreRecord(parsed.data) : null;
  if (!rec || !rec.active) throw new PreferredStoreError("unknown store", "unknown_store");
  await kv.set(key, rec.storeId);
}
