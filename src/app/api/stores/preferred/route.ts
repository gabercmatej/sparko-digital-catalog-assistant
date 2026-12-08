/**
 * GET /api/stores/preferred  -> { storeId: string | null }
 * PUT /api/stores/preferred  { storeId: string | null } -> { storeId }
 *
 * The signed-in account's preferred store (explicit setting, CONTRACTS C3). Only the store ID is stored; the
 * request never carries the user's location. Session required (also enforced by src/proxy.ts); PUT is CSRF-checked.
 * A-09: 404 for both methods while NEXT_PUBLIC_SPARKO_STORE_FINDER is off (the feature does not exist then).
 */
import { getSessionState, sameOrigin, storeUnavailableResponse } from "@/lib/auth/server";
import { isStoreFinderEnabled } from "@/lib/features";
import { getPreferredStoreId, PreferredStoreError, setPreferredStoreId } from "@/lib/stores";

export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE });
const notFound = () => json({ error: "Ni najdeno.", code: "not_found" }, 404);

async function session() {
  const state = await getSessionState();
  if (state === "unavailable") return { response: storeUnavailableResponse(), account: null };
  if (!state) return { response: json({ error: "Za dostop se prijavite.", code: "unauthorized" }, 401), account: null };
  return { response: null, account: state.account };
}

function failure(e: unknown): Response {
  if (e instanceof PreferredStoreError) {
    if (e.code === "unknown_store") return json({ error: "Neznana trgovina.", code: "unknown_store" }, 400);
    if (e.code === "invalid_account") return json({ error: "Neveljaven račun.", code: "invalid_account" }, 400);
  }
  console.error("[stores] preferred store unavailable");
  return storeUnavailableResponse();
}

export async function GET() {
  if (!isStoreFinderEnabled()) return notFound();
  const s = await session();
  if (!s.account) return s.response;
  try {
    return json({ storeId: await getPreferredStoreId(s.account) });
  } catch (e) {
    return failure(e);
  }
}

export async function PUT(request: Request) {
  if (!isStoreFinderEnabled()) return notFound();
  if (!sameOrigin(request)) return json({ ok: false }, 403);
  const s = await session();
  if (!s.account) return s.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Neveljavna zahteva.", code: "bad_request" }, 400);
  }
  const storeId = (body as { storeId?: unknown } | null)?.storeId;
  if (storeId !== null && typeof storeId !== "string") return json({ error: "Neveljavna zahteva.", code: "bad_request" }, 400);
  try {
    await setPreferredStoreId(s.account, storeId);
    return json({ storeId });
  } catch (e) {
    return failure(e);
  }
}
