/**
 * /api/personalization — the user's own personalization controls (C4).
 *   GET    → ProfileView (on/off, every active preference with source, confidence, support, recency, expiry)
 *   PUT    { enabled: boolean } → opt in / opt out (opt out drops everything inferred)
 *   DELETE → delete all personalization data of the account
 * 404 while the NEXT_PUBLIC_SPARKO_PERSONALIZATION switch is off. See src/lib/personalization/http.ts.
 */
import { deleteAllPersonalization, getProfileView, setEnabled } from "@/lib/personalization";
import { guard, json, logRouteFailure, readBody, unavailable } from "@/lib/personalization/http";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const g = await guard(request);
  if (g.response) return g.response;
  try {
    return json(200, await getProfileView(g.account));
  } catch (err) {
    logRouteFailure("view", err);
    return unavailable();
  }
}

export async function PUT(request: Request) {
  const g = await guard(request);
  if (g.response) return g.response;
  const b = await readBody(request);
  if (b.response) return b.response;
  if (typeof b.body.enabled !== "boolean") return json(400, { error: "Neveljavna zahteva.", code: "bad_request" });
  try {
    return json(200, await setEnabled(g.account, b.body.enabled));
  } catch (err) {
    logRouteFailure("setEnabled", err);
    return unavailable();
  }
}

export async function DELETE(request: Request) {
  const g = await guard(request, { allowWhenOff: true });
  if (g.response) return g.response;
  try {
    await deleteAllPersonalization(g.account);
    return json(200, { ok: true });
  } catch (err) {
    logRouteFailure("deleteAll", err);
    return unavailable();
  }
}
