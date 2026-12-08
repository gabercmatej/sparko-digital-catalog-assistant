import { hasValidSession, storeUnavailableResponse, getSessionState } from "@/lib/auth/server";
import { catalogPayload, type CatalogPayloadKind } from "./clientPayload";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * Session-gated JSON of one catalog dataset (the proxy already 401s unauthenticated /api/*; this re-checks like the other
 * data routes). `?v=<hash>` equal to the current content hash makes the response immutable in the browser's PRIVATE cache
 * (the URL changes whenever the data does); anything else must revalidate.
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
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": versioned ? "private, max-age=31536000, immutable" : "private, no-cache",
      ETag: `"${hash}"`,
      Vary: "Cookie",
    },
  });
}
