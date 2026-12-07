/**
 * First authentication gate for every request except framework chunks and brand images.
 *
 * - /prijava, /aktivacija and /api/auth/* are public (signed-in visitors go straight to the app).
 * - /aktivacija?token=… moves the one-time token into a short-lived HttpOnly cookie and redirects to
 *   /aktivacija without it, so the token never stays in the address bar, history or a Referer.
 * - Pages and /api/*: the session is validated against the durable store (account active, session
 *   not revoked, browser still authorized) and the visit is recorded. /skrbnik and /api/admin/* are
 *   for admin accounts only.
 * - Files (leaflet pages, product photos): seal + device cookie are checked without a store call, so
 *   a revoked browser can still load images it has cached links to until its 24 h seal expires.
 * - Missing store/secret counts as "not signed in" (fail closed). A store ERROR is an outage, not a sign-out:
 *   one retry after a short jitter, then 503 + Retry-After (never a login redirect, the cookie is never
 *   cleared). Round trips per page request: 2 for a reviewer (session+account, device slot), 1 for an admin.
 *   The validated session is handed to the server re-check through a MAC'd internal request header (see
 *   lib/auth/handoff.ts), so layouts and route handlers do not repeat the lookup. Any client-sent copy of that
 *   header is deleted here on every request.
 *
 * Server code re-checks the session itself (layouts, route handlers); this is not the only check.
 */
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { recordActivity } from "@/lib/auth/analytics";
import { isWellFormedSecret } from "@/lib/auth/accounts";
import { authBackend } from "@/lib/auth/server";
import { HANDOFF_HEADER, signHandoff } from "@/lib/auth/handoff";
import {
  ACTIVATION_COOKIE,
  DEVICE_COOKIE,
  SESSION_COOKIE,
  activationCookieOptions,
  isSecureRequest,
  safeNext,
  unsealSession,
  validateSession,
  type ValidSession,
} from "@/lib/auth/session";

const PUBLIC_API = new Set(["/api/auth/login", "/api/auth/logout", "/api/auth/session"]);
const NO_STORE = { "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };

const isAdminPath = (p: string) => p === "/skrbnik" || p.startsWith("/skrbnik/") || p.startsWith("/api/admin/");
const isFile = (p: string) => !p.startsWith("/api/") && (/\.[a-z0-9]+$/i.test(p) || p.startsWith("/_next/"));
const isPrefetch = (r: NextRequest) => r.headers.get("next-router-prefetch") === "1" || r.headers.get("purpose") === "prefetch";

const RETRY_AFTER = "30";
const UNAVAILABLE_TEXT = "Storitev je trenutno nedosegljiva. Poskusi znova čez minuto.";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function unavailable(pathname: string) {
  const headers = { ...NO_STORE, "Retry-After": RETRY_AFTER };
  if (pathname.startsWith("/api/")) return NextResponse.json({ ok: false, error: "store_unavailable" }, { status: 503, headers });
  const html = `<!doctype html><html lang="sl"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Storitev ni na voljo</title></head><body><p>${UNAVAILABLE_TEXT}</p></body></html>`;
  return new NextResponse(html, { status: 503, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}

function withHeaders(res: NextResponse) {
  for (const [k, v] of Object.entries(NO_STORE)) res.headers.set(k, v);
  return res;
}

/** Pass the request on with any client-sent hand-off header removed (and ours set when given). */
function forward(request: NextRequest, handoff?: string) {
  const headers = new Headers(request.headers);
  headers.delete(HANDOFF_HEADER);
  if (handoff) headers.set(HANDOFF_HEADER, handoff);
  return NextResponse.next({ request: { headers } });
}

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  const { pathname, search, searchParams } = request.nextUrl;
  if (PUBLIC_API.has(pathname)) return forward(request);

  // Strip the activation token from the URL before anything renders.
  if (pathname === "/aktivacija" && searchParams.has("token")) {
    const res = withHeaders(NextResponse.redirect(new URL("/aktivacija", request.url)));
    const token = searchParams.get("token") ?? "";
    if (isWellFormedSecret(token)) res.cookies.set(ACTIVATION_COOKIE, token, activationCookieOptions(isSecureRequest(request.url)));
    return res;
  }

  const backend = authBackend();
  const sessionCookie = request.cookies.get(SESSION_COOKIE)?.value;
  const deviceCookie = request.cookies.get(DEVICE_COOKIE)?.value;

  if (isFile(pathname)) {
    const sealed = backend && sessionCookie ? await unsealSession(sessionCookie, backend.secret, deviceCookie) : null;
    if (sealed) return forward(request);
    return new NextResponse("Unauthorized", { status: 401, headers: NO_STORE });
  }

  let session: ValidSession | null = null;
  let storeDown = false;
  if (backend && sessionCookie) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        session = await validateSession(backend.store, backend.secret, sessionCookie, deviceCookie);
        storeDown = false;
        break;
      } catch {
        storeDown = true;
        if (attempt === 0) await sleep(50 + Math.random() * 100);
      }
    }
    if (storeDown) console.error("[auth] proxy session check failed: store unavailable");
  }

  if (storeDown && pathname !== "/prijava" && pathname !== "/aktivacija") return unavailable(pathname);

  if (pathname === "/prijava" || pathname === "/aktivacija") {
    if (session) return withHeaders(NextResponse.redirect(new URL(safeNext(searchParams.get("next")), request.url)));
    return withHeaders(forward(request));
  }

  if (session) {
    if (isAdminPath(pathname) && session.account.role !== "admin") {
      if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Dostop zavrnjen.", code: "forbidden" }, { status: 403, headers: NO_STORE });
      return withHeaders(NextResponse.redirect(new URL("/domov", request.url)));
    }
    if (!isPrefetch(request) && backend) {
      const pageView = request.headers.get("sec-fetch-dest") === "document";
      event.waitUntil(recordActivity(backend.store, session.account.id, { pageView }).catch(() => console.error("[auth] visit not recorded: store unavailable")));
    }
    const res = backend && sessionCookie ? forward(request, signHandoff(session, sessionCookie, deviceCookie, backend.secret)) : forward(request);
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    if (isAdminPath(pathname)) res.headers.set("Cache-Control", "no-store, max-age=0");
    return res;
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Za dostop se prijavite.", code: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const login = new URL("/prijava", request.url);
  if (pathname !== "/") login.searchParams.set("next", `${pathname}${search}`);
  return withHeaders(NextResponse.redirect(login));
}

export const config = {
  // Everything except build chunks (shared with the login page), favicon, manifest and brand images.
  matcher: ["/((?!_next/static|favicon\\.ico|manifest\\.webmanifest|brand/).*)"],
};
