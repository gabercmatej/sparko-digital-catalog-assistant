/**
 * Abuse and cost limits for /api/chat (V1).
 *
 * 1) Live-AI quota (`checkLiveQuota`, S9 A5-01). The store is resolved through the auth layer (`getStore`), so both
 *    the Vercel Marketplace names KV_REST_API_URL / KV_REST_API_TOKEN and UPSTASH_REDIS_REST_URL / _TOKEN work.
 *    A live model call needs ALL of:
 *      - the per-IP window (default 20 live requests / 10 minutes, hashed IP);
 *      - the per-account and global DAILY caps, shared with V2 (`checkV2Quota`: same counters, so V1 + V2 together
 *        stay under CHAT_V2_DAILY_USER_LIMIT / CHAT_V2_DAILY_GLOBAL_LIMIT, default 40 / 1500 per Ljubljana day).
 *    Fail closed: no store in production → live AI is DISABLED ("limiter_not_configured"), whatever
 *    ALLOW_UNLIMITED_AI says; a store error → "limiter_error". Only outside production, with no store AND
 *    ALLOW_UNLIMITED_AI=true, is live AI allowed without counting. A denied quota never blocks the answer: the
 *    orchestrator returns the deterministic reply with a notice (mode "fallback").
 * 2) Burst limiter for ALL chat requests (default 30 / minute): durable and keyed on the signed-in account
 *    (`accountBurstLimiter`, shared by V1 and V2); the in-memory per-instance limiter is its fallback when the store
 *    is not configured or fails.
 */
import { createHash } from "node:crypto";
import { getStore, type Store } from "@/lib/auth/store";
import { checkV2Quota, type V2QuotaResult } from "@/lib/assistant/v2/sessionStoreQuota";

export const LIVE_LIMIT = 20;
export const LIVE_WINDOW_SECONDS = 600;
export const BURST_LIMIT = 30;
export const BURST_WINDOW_MS = 60_000;

export type Env = Record<string, string | undefined>;

export function hashIp(ip: string, salt = "sparko-v1"): string {
  return createHash("sha256").update(`${salt}:${ip}`).digest("hex").slice(0, 32);
}

/** Client IP from proxy headers (Vercel sets x-forwarded-for). Falls back to a shared bucket. */
export function clientIp(headers: Headers): string {
  const xff = headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim().slice(0, 64) || "unknown";
  return (headers.get("x-real-ip") ?? "unknown").trim().slice(0, 64);
}

// ------------------------------------------------------------- in-memory burst limiter (non-durable)

type Bucket = { count: number; resetAt: number };

export function createBurstLimiter(limit = BURST_LIMIT, windowMs = BURST_WINDOW_MS) {
  const buckets = new Map<string, Bucket>();
  return {
    check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
      if (buckets.size > 5000) {
        for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
      }
      const b = buckets.get(key);
      if (!b || b.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSec: 0 };
      }
      b.count += 1;
      if (b.count > limit) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

/** Shared per-instance limiter (memory fallback of the durable account limiter below). */
/** CHAT_BURST_LIMIT overrides the per-minute limit (set only by the E2E test server, which sends many requests from one IP). */
export const burstLimiter = createBurstLimiter(Number(process.env.CHAT_BURST_LIMIT) || BURST_LIMIT);

// ------------------------------------------------------------- durable, account-keyed burst limiter (S7 R4 #9)

export type BurstResult = { allowed: boolean; retryAfterSec: number };
export type BurstLimiter = { check(key: string, now?: number): Promise<BurstResult> };

/**
 * The burst bucket of a signed-in account, shared by V1 (/api/chat) and V2 (/api/chat/v2): one user, one bucket, on
 * every instance. Hashed and namespaced, so the account id never appears in a store key or a log line.
 */
export function accountBurstKey(accountId: string): string {
  return "v2a:" + createHash("sha256").update(`sparko-v2-burst:${accountId}`).digest("hex").slice(0, 32);
}

/**
 * Fixed-window burst limiter in the durable store (one pipeline: INCR + EXPIRE, i.e. one round trip), so the limit
 * holds across serverless instances and restarts. No store configured, or a store error: the per-instance memory
 * limiter decides (a store outage must not block chat, and must not let a burst through unlimited either).
 */
export function createDurableBurstLimiter(opts: { store: () => Store | null; limit?: number; windowMs?: number; memory?: ReturnType<typeof createBurstLimiter> }): BurstLimiter {
  const limit = opts.limit ?? BURST_LIMIT;
  const windowMs = opts.windowMs ?? BURST_WINDOW_MS;
  const memory = opts.memory ?? createBurstLimiter(limit, windowMs);
  return {
    async check(key, now = Date.now()) {
      const store = opts.store();
      if (!store) return memory.check(key, now);
      const windowId = Math.floor(now / windowMs);
      const k = store.key("burst", key, windowId);
      try {
        const [count] = await store.pipeline([
          ["INCR", k],
          ["EXPIRE", k, Math.ceil(windowMs / 1000) + 5],
        ]);
        const n = Number(count);
        if (!Number.isFinite(n)) throw new Error("bad count");
        if (n > limit) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(((windowId + 1) * windowMs - now) / 1000)) };
        return { allowed: true, retryAfterSec: 0 };
      } catch {
        console.warn("[chat] burst limiter: store unavailable, using the per-instance limiter");
        return memory.check(key, now);
      }
    },
  };
}

/** The production account limiter (store from the auth env; memory fallback = `burstLimiter`). */
export const accountBurstLimiter: BurstLimiter = createDurableBurstLimiter({
  store: () => getStore(),
  limit: Number(process.env.CHAT_BURST_LIMIT) || BURST_LIMIT,
  memory: burstLimiter,
});

// ------------------------------------------------------------- durable live-AI quota

export type LiveQuotaResult = { allowed: true } | { allowed: false; reason: "quota_exceeded" | "limiter_not_configured" | "limiter_error" };

/** True when the durable store is configured under either name set (UPSTASH_REDIS_REST_* or KV_REST_API_*). */
export function upstashConfigured(env: Env = process.env): boolean {
  return getStore(env) !== null;
}

/** Daily per-account + global check; default = the V2 counters (`checkV2Quota`), so V1 and V2 share one budget. */
export type DailyQuota = (accountId: string) => Promise<V2QuotaResult>;

export async function checkLiveQuota(
  ipHash: string,
  opts: { accountId: string; env?: Env; store?: Store | null; daily?: DailyQuota; now?: number; limit?: number; windowSeconds?: number },
): Promise<LiveQuotaResult> {
  const env = opts.env ?? process.env;
  const store = opts.store === undefined ? getStore(env) : opts.store;
  if (!store) {
    // Fail closed. ALLOW_UNLIMITED_AI is honoured only outside production (local dev without a store).
    if (env.NODE_ENV !== "production" && env.ALLOW_UNLIMITED_AI === "true") return { allowed: true };
    return { allowed: false, reason: "limiter_not_configured" };
  }
  const limit = opts.limit ?? LIVE_LIMIT;
  const windowSeconds = opts.windowSeconds ?? LIVE_WINDOW_SECONDS;
  const windowId = Math.floor((opts.now ?? Date.now()) / 1000 / windowSeconds);
  const key = store.key("ai", ipHash, windowId);
  try {
    const [count] = await store.pipeline([
      ["INCR", key],
      ["EXPIRE", key, windowSeconds + 60],
    ]);
    const n = Number(count);
    if (!Number.isFinite(n)) return { allowed: false, reason: "limiter_error" };
    if (n > limit) return { allowed: false, reason: "quota_exceeded" };
  } catch {
    return { allowed: false, reason: "limiter_error" };
  }
  let daily: V2QuotaResult;
  try {
    daily = await (opts.daily ?? ((id: string) => checkV2Quota(id, { env })))(opts.accountId);
  } catch {
    return { allowed: false, reason: "limiter_error" };
  }
  if (daily.allowed) return { allowed: true };
  if (daily.reason === "user_daily" || daily.reason === "global_daily") return { allowed: false, reason: "quota_exceeded" };
  if (daily.reason === "not_configured") return { allowed: false, reason: "limiter_not_configured" };
  return { allowed: false, reason: "limiter_error" };
}

// ------------------------------------------------------------- one turn at a time per account (S7 R4 #8)

export type TurnLock = {
  /**
   * An owner token when this request may run a turn; null while another turn of the same account is still running.
   * Only the token gives the lock back (review M4): a late release cannot delete a newer turn's lock.
   */
  acquire(key: string): Promise<string | null | typeof LOCK_UNAVAILABLE>;
  /** Give the lock back only while it is still held with `token` (atomic compare-and-delete in the store). */
  release(key: string, token: string): Promise<void>;
};

/**
 * `acquire` answer when the durable store errored in production: the lock cannot be taken safely (a per-instance lock
 * would let two instances run two turns of one account), so the route answers 503 instead (R6-07, fail closed).
 */
export const LOCK_UNAVAILABLE = "unavailable" as const;

/** Longer than the chat routes' maxDuration (60 s): a lock whose release was lost (instance killed) expires by itself. */
export const TURN_LOCK_SECONDS = 75;

/** Atomic compare-and-delete: delete KEYS[1] only while it still holds this owner's token (ARGV[1]). */
export const TURN_UNLOCK_SCRIPT = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

const ownerToken = (): string => globalThis.crypto.randomUUID();

/**
 * Account-keyed "turn in progress" flag in the durable store (SET NX EX with a random owner token: one round trip to
 * take; an EVAL compare-and-delete to give back), so a second tab or a replayed request cannot start a parallel model
 * turn for the same account, and a turn that releases late (its lock expired and another turn took it) cannot free the
 * other turn's lock. No store configured (or a store error outside production): a per-instance map decides. A store
 * error in production returns LOCK_UNAVAILABLE (fail closed). The burst limiter keeps its memory fallback on a store error.
 */
export function createTurnLock(opts: { store: () => Store | null; ttlSeconds?: number }): TurnLock {
  const ttl = opts.ttlSeconds ?? TURN_LOCK_SECONDS;
  const local = new Map<string, { token: string; until: number }>();
  const localAcquire = (key: string): string | null => {
    const now = Date.now();
    const held = local.get(key);
    if (held && held.until > now) return null;
    const token = ownerToken();
    local.set(key, { token, until: now + ttl * 1000 });
    return token;
  };
  return {
    async acquire(key) {
      const store = opts.store();
      if (!store) return localAcquire(key);
      const token = ownerToken();
      try {
        return (await store.run("SET", store.key("turn", key), token, "NX", "EX", ttl)) === "OK" ? token : null;
      } catch {
        // R6-07: a configured store that errors fails closed in production (a per-instance lock would let two
        // instances run two turns of one account). Outside production, or with no store configured (above), the
        // per-instance lock keeps dev/test/E2E working.
        if (process.env.NODE_ENV === "production") {
          console.warn("[chat] turn lock: store unavailable, refusing the turn");
          return LOCK_UNAVAILABLE;
        }
        console.warn("[chat] turn lock: store unavailable, using the per-instance lock");
        return localAcquire(key);
      }
    },
    async release(key, token) {
      if (local.get(key)?.token === token) local.delete(key);
      const store = opts.store();
      if (!store) return;
      try {
        await store.run("EVAL", TURN_UNLOCK_SCRIPT, 1, store.key("turn", key), token);
      } catch {
        /* expires after TURN_LOCK_SECONDS */
      }
    },
  };
}

export const accountTurnLock: TurnLock = createTurnLock({ store: () => getStore() });
