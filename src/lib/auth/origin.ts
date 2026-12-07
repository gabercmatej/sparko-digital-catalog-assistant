/**
 * CSRF check for state-changing route handlers (every POST under src/app/api). Pure: no store, no cookies, no
 * Next request scope, so handlers that are unit-tested with injected deps can call it directly.
 *
 * Allowed: Origin equals the request host, or Origin is absent but the browser marked the request
 * `Sec-Fetch-Site: same-origin`. A missing Origin without that header (curl, old clients, stripped headers) and any
 * foreign or malformed Origin are rejected.
 */
const NO_STORE = { "Cache-Control": "no-store" };

export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.headers.get("sec-fetch-site") === "same-origin";
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** A 403 JSON response for a cross-site or origin-less request, otherwise null. */
export function requireSameOrigin(request: Request): Response | null {
  if (sameOrigin(request)) return null;
  return Response.json({ error: "Dostop zavrnjen.", code: "forbidden" }, { status: 403, headers: NO_STORE });
}
