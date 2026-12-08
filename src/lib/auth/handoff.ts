/**
 * Proxy -> server hand-off of a session that the proxy has JUST validated against the store (S7 R4-7: at most 2 store
 * round trips per page request instead of 4).
 *
 * The proxy validates the session (store), then sets an internal request header carrying that result, MAC'd with the
 * auth secret and bound to the exact session + device cookies of this request, valid for HANDOFF_TTL_MS. The server
 * re-check (layouts, route handlers) accepts it instead of a second store lookup. It never weakens the check:
 *  - the proxy DELETES any incoming header of this name on every request it sees, so a client cannot inject one;
 *  - a header that reaches the server without a valid MAC, with other cookies, or expired is ignored and the server
 *    falls back to the full store validation (defense in depth when a matcher change lets a request past the proxy);
 *  - the header is a request header only; it is never sent to the browser.
 * Revocation semantics are unchanged: validity is decided by the store exactly once per request, as before.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ValidSession } from "./session";

export const HANDOFF_HEADER = "x-sparko-auth";
// R6-12: 5 s. The only consumer is sessionStateFromCookies (server.ts), which reads the header from the same request
// the proxy just forwarded (proxy -> route/page, verified at the start of the handler); an expired or failed
// verification falls back to a store lookup, so a short TTL costs one read at worst, never a sign-out.
export const HANDOFF_TTL_MS = 5_000;

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const h = (s: string | undefined) => createHash("sha256").update(s ?? "").digest("base64url");
const mac = (secret: string, payload: string) => createHmac("sha256", secret).update(`sparko-handoff|v1|${payload}`).digest("base64url");

type Payload = { v: 1; c: string; d: string; exp: number; s: ValidSession };

export function signHandoff(session: ValidSession, sessionCookie: string, deviceCookie: string | undefined, secret: string, now = Date.now()): string {
  const s: ValidSession = { ...session, account: { ...session.account, passwordHash: "" } };
  const payload = b64(JSON.stringify({ v: 1, c: h(sessionCookie), d: h(deviceCookie), exp: now + HANDOFF_TTL_MS, s } satisfies Payload));
  return `${payload}.${mac(secret, payload)}`;
}

/** The handed-off session, or null (absent, forged, other cookies, expired, malformed). Never throws. */
export function verifyHandoff(
  value: string | null | undefined,
  sessionCookie: string | undefined,
  deviceCookie: string | undefined,
  secret: string,
  now = Date.now(),
): ValidSession | null {
  if (!value || !sessionCookie || value.length > 8192) return null;
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const payload = value.slice(0, dot);
  const given = Buffer.from(value.slice(dot + 1), "utf8");
  const expected = Buffer.from(mac(secret, payload), "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<Payload>;
    if (p.v !== 1 || typeof p.exp !== "number" || p.exp < now || p.exp > now + HANDOFF_TTL_MS) return null;
    if (p.c !== h(sessionCookie) || p.d !== h(deviceCookie)) return null;
    const s = p.s;
    if (!s || typeof s.sid !== "string" || !s.account || typeof s.account.id !== "string") return null;
    if (s.account.role !== "admin" && s.account.role !== "reviewer") return null;
    return s;
  } catch {
    return null;
  }
}
