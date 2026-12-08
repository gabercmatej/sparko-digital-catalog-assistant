import { hasValidSession, storeUnavailableResponse, getSessionState } from "@/lib/auth/server";
import { catalogPayload, type CatalogPayloadKind } from "./clientPayload";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Session-gated JSON of one catalog dataset (the proxy already 401s unauthenticated /api/*; this re-checks like the other
 * data routes). `?v=<hash>` equal to the current content hash makes the response fresh for a day in the browser's PRIVATE
 * cache (A-16: not `immutable` for a year, so a bad payload under a valid hash ages out); anything else must revalidate.
 * After that a revalidation with the ETag (`If-None-Match`) is a 304 without the body.
 */
export async function catalogPayloadResponse(req: Request, kind: CatalogPayloadKind): Promise<Response> {
  const state = await getSessionState();
  if (state === "unavailable") return storeUnavailableResponse();
  if (!state || !(await hasValidSession())) {
    return Response.json({ error: "Za dostop se prijavite.", code: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  const { body, hash } = catalogPayload(kind);
  const v = new URL(req.url).searchParams.get("v");
  const versioned = v !== null && v.split("-").includes(hash);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": versioned ? "private, max-age=86400" : "private, no-cache",
    ETag: `"${hash}"`,
    Vary: "Cookie",
  };
  const inm = req.headers.get("if-none-match");
  if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === headers.ETag)) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers });
}
