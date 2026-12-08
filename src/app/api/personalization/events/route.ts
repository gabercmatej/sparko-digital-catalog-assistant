/**
 * POST /api/personalization/events  { events: ShoppingEvent[] (1..20) }
 * Records UI shopping signals (save / unsave / view / like / dislike / compare / category_browse / rec_accepted /
 * rec_rejected / stated_preference). Idempotent by eventId; nothing is written while the user's personalization
 * is off. Never accepts free text (search and chat queries are resolved to ids/slugs on the caller's side).
 * The client sends these fire-and-forget (fetch keepalive), so the UI never waits on learning.
 */
import { recordShoppingEvent } from "@/lib/personalization";
import { badRequest, guard, json, logRouteFailure, readBody, unavailable } from "@/lib/personalization/http";
import { MAX_EVENTS_PER_REQUEST } from "@/lib/personalization/schema";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const g = await guard(request);
  if (g.response) return g.response;
  const b = await readBody(request);
  if (b.response) return b.response;
  const events = b.body.events;
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS_PER_REQUEST) return badRequest();
  try {
    const result = await recordShoppingEvent(g.account, events);
    return json(200, result);
  } catch (err) {
    logRouteFailure("events", err);
    return unavailable();
  }
}
