/**
 * Durable sign-in attempt limits (fixed windows in the store, shared by all Vercel instances):
 *   - per client IP (hashed): every attempt counts, LOGIN_IP_LIMIT per window;
 *   - per username + IP (both hashed, also unknown usernames): every attempt is counted atomically BEFORE
 *     the password check (so parallel bursts cannot overshoot), and a successful sign-in gives its attempt
 *     back — effectively LOGIN_ACCOUNT_LIMIT failures per window per (username, IP). A flood from one IP
 *     therefore cannot lock the real reviewer out when they sign in from another IP (S6 L-2);
 *   - per username across all IPs: a coarser ceiling (LOGIN_ACCOUNT_CEILING) that still stops a
 *     distributed guessing attack, but needs many IPs to trip.
 * The store is required: if it errors, sign-in is refused (fail closed). The scrypt check itself
 * also costs a few hundred ms per attempt.
 */
import { hashIp } from "@/lib/assistant/ratelimit";
import { foldUsername, sha256 } from "./accounts";
import type { Store } from "./store";

export const LOGIN_IP_LIMIT = 20;
export const LOGIN_ACCOUNT_LIMIT = 10;
/** Failures per username across ALL IPs per window (distributed-attack ceiling; one IP alone cannot reach it). */
export const LOGIN_ACCOUNT_CEILING = 60;
export const LOGIN_WINDOW_SECONDS = 15 * 60;

const windowId = (now: number) => Math.floor(now / 1000 / LOGIN_WINDOW_SECONDS);
const userHash = (identifier: string) => sha256(`sparko-login:${foldUsername(identifier)}`).slice(0, 32);
const ceilingKey = (store: Store, identifier: string, now: number) => store.key("rl", "acct", userHash(identifier), windowId(now));
const pairKey = (store: Store, ip: string, identifier: string, now: number) =>
  store.key("rl", "acctip", userHash(identifier), hashIp(ip, "sparko-login-v2"), windowId(now));

/** Counts this attempt against the IP and checks the (username, IP) failure budget. Throws StoreError. */
export async function checkLoginAttempt(store: Store, ip: string, identifier: string, now = Date.now()): Promise<boolean> {
  const ipKey = store.key("rl", "ip", hashIp(ip, "sparko-login-v2"), windowId(now));
  const pair = pairKey(store, ip, identifier, now);
  const ceiling = ceilingKey(store, identifier, now);
  const ttl = LOGIN_WINDOW_SECONDS + 60;
  const [ipCount, , pairCount, , ceilingCount] = await store.pipeline([
    ["INCR", ipKey],
    ["EXPIRE", ipKey, ttl],
    ["INCR", pair],
    ["EXPIRE", pair, ttl],
    ["INCR", ceiling],
    ["EXPIRE", ceiling, ttl],
  ]);
  return Number(ipCount) <= LOGIN_IP_LIMIT && Number(pairCount) <= LOGIN_ACCOUNT_LIMIT && Number(ceilingCount) <= LOGIN_ACCOUNT_CEILING;
}

/** Gives a successful sign-in's attempt back, so only failures use up the budgets. */
export async function refundLoginAttempt(store: Store, ip: string, identifier: string, now = Date.now()): Promise<void> {
  await store.pipeline([
    ["DECR", pairKey(store, ip, identifier, now)],
    ["DECR", ceilingKey(store, identifier, now)],
  ]);
}
