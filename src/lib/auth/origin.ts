/**
 * CSRF check for state-changing route handlers (every POST under src/app/api). Pure: no store, no cookies, no
 * Next request scope, so handlers that are unit-tested with injected deps can call it directly.
 *
 * Allowed: Origin equals the request host, or Origin is absent but the browser marked the request
 * `Sec-Fetch-Site: same-origin`. A missing Origin without that header (curl, old clients, stripped headers) and any
 * foreign or malformed Origin are rejected.
 */
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * R6-11: x-forwarded-host is client-controlled unless a trusted proxy overwrites it, so it is honoured only on Vercel
 * (VERCEL=1). Elsewhere (self-host, `next start`, E2E on localhost) the plain `host` header decides. SPARKO_PUBLIC_URL,
 * when set, adds its origin as a second accepted origin.
 */
function publicHost(): string | null {
  const raw = process.env.SPARKO_PUBLIC_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).host;
  } catch {
    return null;
  }
}

export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return request.headers.get("sec-fetch-site") === "same-origin";
  const onVercel = process.env.VERCEL === "1";
  const host = (onVercel ? request.headers.get("x-forwarded-host") : null) ?? request.headers.get("host");
  try {
    const got = new URL(origin).host;
    if (host && got === host) return true;
    const pub = publicHost();
    return !!pub && got === pub;
  } catch {
    return false;
  }
}

/** A 403 JSON response for a cross-site or origin-less request, otherwise null. */
export function requireSameOrigin(request: Request): Response | null {
  if (sameOrigin(request)) return null;
  return Response.json({ error: "Dostop zavrnjen.", code: "forbidden" }, { status: 403, headers: NO_STORE });
}
