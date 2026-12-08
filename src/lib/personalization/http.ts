/**
 * Shared guard for the /api/personalization route handlers. Server-only.
 *
 * Order: feature switch (404 when OFF) → same-origin check on every method (all handlers are cheap but read or
 * write a private profile, so cross-site requests are refused even for reads) → session (503 store down,
 * 401 signed out) → bounded JSON body.
 */
import { getSessionState, requireSameOrigin, storeUnavailableResponse } from "@/lib/auth/server";
import { isPersonalizationAvailable } from "./flag";
import type { AccountRef } from "./storeAdapter";

export const NO_STORE = { "Cache-Control": "no-store" } as const;
export const MAX_BODY_BYTES = 16 * 1024;

export function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export const unavailable = () => json(503, { error: "Storitev ni na voljo.", code: "unavailable" });
export const badRequest = () => json(400, { error: "Neveljavna zahteva.", code: "bad_request" });

export type Guarded = { account: AccountRef; response: null } | { account: null; response: Response };

/** `allowWhenOff`: only for DELETE /api/personalization, so stored data can always be erased even after the switch is turned off. */
export async function guard(request: Request, opts: { allowWhenOff?: boolean } = {}): Promise<Guarded> {
  if (!opts.allowWhenOff && !isPersonalizationAvailable()) return { account: null, response: json(404, { error: "Ni najdeno.", code: "disabled" }) };
  const forbidden = requireSameOrigin(request);
  if (forbidden) return { account: null, response: forbidden };
  const session = await getSessionState();
  if (session === "unavailable") return { account: null, response: storeUnavailableResponse() };
  if (!session) return { account: null, response: json(401, { error: "Za dostop se prijavite.", code: "unauthorized" }) };
  return { account: { id: session.account.id }, response: null };
}

/** Parses a JSON object body of at most MAX_BODY_BYTES; a Response on failure. */
export async function readBody(request: Request): Promise<{ body: Record<string, unknown>; response: null } | { body: null; response: Response }> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { body: null, response: json(413, { error: "Zahteva je prevelika.", code: "bad_request" }) };
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return { body: null, response: badRequest() };
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return { body: null, response: json(413, { error: "Zahteva je prevelika.", code: "bad_request" }) };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { body: null, response: badRequest() };
    return { body: parsed as Record<string, unknown>, response: null };
  } catch {
    return { body: null, response: badRequest() };
  }
}

export function logRouteFailure(route: string, err: unknown) {
  // Never logs request or profile content.
  console.warn(`[personalization] ${route} failed: ${err instanceof Error ? err.name : "error"}`);
}
