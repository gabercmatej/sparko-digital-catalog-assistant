/**
 * /api/personalization/preferences/{key}  (key as listed by GET /api/personalization, URL-encoded)
 *   PATCH  { polarity: "like" | "dislike" } → correct a category/brand preference (it becomes explicit)
 *   DELETE → remove that one preference
 * 404 when the preference does not exist (or cannot be corrected).
 */
import { correctPreference, getProfileView, removePreference } from "@/lib/personalization";
import { badRequest, guard, json, logRouteFailure, readBody, unavailable } from "@/lib/personalization/http";

export const runtime = "nodejs";

const KEY = /^[a-zA-Z]+:.{1,220}$/;
const notFound = () => json(404, { error: "Nastavitev ne obstaja.", code: "not_found" });

export async function PATCH(request: Request, ctx: RouteContext<"/api/personalization/preferences/[key]">) {
  const g = await guard(request);
  if (g.response) return g.response;
  const { key } = await ctx.params;
  if (!KEY.test(key)) return badRequest();
  const b = await readBody(request);
  if (b.response) return b.response;
  const polarity = b.body.polarity;
  if (polarity !== "like" && polarity !== "dislike") return badRequest();
  try {
    if (!(await correctPreference(g.account, key, polarity))) return notFound();
    return json(200, await getProfileView(g.account));
  } catch (err) {
    logRouteFailure("correct", err);
    return unavailable();
  }
}

export async function DELETE(request: Request, ctx: RouteContext<"/api/personalization/preferences/[key]">) {
  const g = await guard(request);
  if (g.response) return g.response;
  const { key } = await ctx.params;
  if (!KEY.test(key)) return badRequest();
  try {
    if (!(await removePreference(g.account, key))) return notFound();
    return json(200, await getProfileView(g.account));
  } catch (err) {
    logRouteFailure("remove", err);
    return unavailable();
  }
}
