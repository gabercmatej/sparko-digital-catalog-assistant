/**
 * Daily caps on LIVE v2 model turns, per user and global. Day = Europe/Ljubljana calendar date.
 *
 * With a store: counters via INCR + EXPIRE in one pipeline. A denied attempt is still counted (the INCR happens
 * before the decision); that only makes the cap slightly stricter, never looser.
 * Without a store: production fails closed ("not_configured"); elsewhere an in-process counter is used.
 * Deliberately independent of ALLOW_UNLIMITED_AI. Nothing here logs user ids, keys or tokens.
 */
import type { Env, Store } from "@/lib/auth/store";
import { chat2Store } from "./sessionStoreUpstash";

export type V2QuotaResult =
  | { allowed: true }
  | { allowed: false; reason: "user_daily" | "global_daily" | "not_configured" | "store_error" };

const DEFAULT_USER = 40;
const DEFAULT_GLOBAL = 1500;
const COUNTER_TTL_SECONDS = 172_800;

function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function quotaLimits(env: Env = process.env): { perUser: number; global: number } {
  return {
    perUser: parseLimit(env.CHAT_V2_DAILY_USER_LIMIT, DEFAULT_USER),
    global: parseLimit(env.CHAT_V2_DAILY_GLOBAL_LIMIT, DEFAULT_GLOBAL),
  };
}

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" });

export function ljubljanaDay(now: Date): string {
  return dayFormat.format(now);
}

const defaultMemory = new Map<string, number>();

export async function checkV2Quota(
  userId: string,
  opts: { env?: Env; store?: Store | null; now?: Date; memory?: Map<string, number> } = {},
): Promise<V2QuotaResult> {
  const env = opts.env ?? process.env;
  const { perUser, global } = quotaLimits(env);
  const day = ljubljanaDay(opts.now ?? new Date());
  const store = opts.store === undefined ? chat2Store(env) : opts.store;

  if (store) {
    try {
      const uKey = store.key("quota", "u", userId, day);
      const gKey = store.key("quota", "g", day);
      const res = await store.pipeline([
        ["INCR", uKey],
        ["EXPIRE", uKey, COUNTER_TTL_SECONDS],
        ["INCR", gKey],
        ["EXPIRE", gKey, COUNTER_TTL_SECONDS],
      ]);
      const u = Number(res[0]);
      const g = Number(res[2]);
      if (!Number.isFinite(u) || !Number.isFinite(g)) return { allowed: false, reason: "store_error" };
      if (u > perUser) return { allowed: false, reason: "user_daily" };
      if (g > global) return { allowed: false, reason: "global_daily" };
      return { allowed: true };
    } catch {
      return { allowed: false, reason: "store_error" };
    }
  }

  if (env.NODE_ENV === "production") return { allowed: false, reason: "not_configured" };

  const mem = opts.memory ?? defaultMemory;
  const uKey = `u:${userId}:${day}`;
  const gKey = `g:${day}`;
  const u = (mem.get(uKey) ?? 0) + 1;
  const g = (mem.get(gKey) ?? 0) + 1;
  mem.set(uKey, u);
  mem.set(gKey, g);
  if (u > perUser) return { allowed: false, reason: "user_daily" };
  if (g > global) return { allowed: false, reason: "global_daily" };
  return { allowed: true };
}
