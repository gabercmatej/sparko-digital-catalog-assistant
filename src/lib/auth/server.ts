/**
 * Session checks next to sensitive server code (layouts, route handlers). The proxy is the first
 * gate; these keep data protected even if a matcher change ever let a request past it.
 * A missing store/secret means "signed out". A store ERROR is an outage, not a sign-out (S7 R4-7): one retry, then
 * "unavailable" (route handlers answer 503 store_unavailable, never 401, so the chat client keeps the reviewer signed
 * in and no turn is spent). When the proxy has just validated this request it hands the result over (./handoff.ts),
 * so a page costs at most 2 store round trips in total instead of 4.
 */
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { HANDOFF_HEADER, verifyHandoff } from "./handoff";
import { DEVICE_COOKIE, SESSION_COOKIE, authSecret, validateSession, type ValidSession } from "./session";
import { getStore, type Env, type Store } from "./store";

export type AuthBackend = { store: Store; secret: string };

let warned = false;
/** Store + secret, or null (sign-in disabled). Logs variable names — never values — once per instance. */
export function authBackend(env: Env = process.env): AuthBackend | null {
  const store = getStore(env);
  const secret = authSecret(env);
  if (store && secret) return { store, secret };
  if (!warned) {
    warned = true;
    const missing = [!store && "UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN", !secret && "SPARKO_AUTH_SECRET"].filter(Boolean);
    console.error(`[auth] sign-in disabled: missing or invalid ${missing.join(", ")}`);
  }
  return null;
}

/** A session, null (signed out), or "unavailable" (the store failed twice: an outage, not a sign-out). */
export type SessionState = ValidSession | null | "unavailable";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Validates a session from raw cookie values (+ the proxy's hand-off header, if any). Never throws. */
export async function sessionStateFromCookies(
  sessionCookie: string | undefined,
  deviceCookie: string | undefined,
  handoff?: string | null,
): Promise<SessionState> {
  const backend = authBackend();
  if (!backend || !sessionCookie) return null;
  const handed = verifyHandoff(handoff, sessionCookie, deviceCookie, backend.secret);
  if (handed) return handed;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await validateSession(backend.store, backend.secret, sessionCookie, deviceCookie);
    } catch {
      if (attempt === 0) await sleep(50 + Math.random() * 100);
    }
  }
  console.error("[auth] session check failed: store unavailable");
  return "unavailable";
}

/** Like sessionStateFromCookies, with an outage reported as null (callers that only need "is there a session"). */
export async function sessionFromCookies(sessionCookie: string | undefined, deviceCookie: string | undefined): Promise<ValidSession | null> {
  const state = await sessionStateFromCookies(sessionCookie, deviceCookie);
  return state === "unavailable" ? null : state;
}

/** Current request's session state (deduplicated per render). */
export const getSessionState = cache(async (): Promise<SessionState> => {
  const jar = await cookies();
  let handoff: string | null = null;
  try {
    handoff = (await headers()).get(HANDOFF_HEADER);
  } catch {
    handoff = null;
  }
  return sessionStateFromCookies(jar.get(SESSION_COOKIE)?.value, jar.get(DEVICE_COOKIE)?.value, handoff);
});

/** Current request's session (deduplicated per render); an outage reads as null. */
export async function getSession(): Promise<ValidSession | null> {
  const state = await getSessionState();
  return state === "unavailable" ? null : state;
}

export async function hasValidSession(): Promise<boolean> {
  return (await getSession()) !== null;
}

const NO_STORE = { "Cache-Control": "no-store" };

/** 503 for a store outage: the client must not treat it as a sign-out. */
export function storeUnavailableResponse(): Response {
  return Response.json({ ok: false, error: "store_unavailable" }, { status: 503, headers: { ...NO_STORE, "Retry-After": "30" } });
}

/** Route handlers: 401 when the request has no valid session, 503 during a store outage, otherwise null. */
export async function rejectUnauthenticated(): Promise<Response | null> {
  const state = await getSessionState();
  if (state === "unavailable") return storeUnavailableResponse();
  if (state) return null;
  return Response.json({ error: "Za dostop se prijavite.", code: "unauthorized" }, { status: 401, headers: NO_STORE });
}

/** Admin route handlers: the admin session, or a 401/403 response. */
export async function requireAdmin(): Promise<{ session: ValidSession; response: null } | { session: null; response: Response }> {
  const state = await getSessionState();
  if (state === "unavailable") return { session: null, response: storeUnavailableResponse() };
  const session = state;
  if (!session) return { session: null, response: Response.json({ error: "Za dostop se prijavite.", code: "unauthorized" }, { status: 401, headers: NO_STORE }) };
  if (session.account.role !== "admin") return { session: null, response: Response.json({ error: "Dostop zavrnjen.", code: "forbidden" }, { status: 403, headers: NO_STORE }) };
  return { session, response: null };
}

/** CSRF check (see ./origin.ts; re-exported here for the existing auth route imports). */
export { requireSameOrigin, sameOrigin } from "./origin";
