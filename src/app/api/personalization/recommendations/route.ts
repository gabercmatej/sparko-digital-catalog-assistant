/**
 * POST /api/personalization/recommendations
 *   { surface?: "home"|"collection"|"discounts"|"new_catalogs", savedProductIds?: string[], excludeIds?: string[],
 *     limit?: 1..12, catalogIds?: string[] }
 * → { enabled, items: RecItem[] } — ids + verified Slovenian reasons only; the client renders them from its catalog.
 * POST (not GET) because the saved list lives on the client and is sent per request; it is never stored here.
 * Personalization off → enabled false and non-personalized items (the UI then keeps its existing behaviour).
 */
import { z } from "zod";
import { getRecommendationsWithState } from "@/lib/personalization";
import { badRequest, guard, json, logRouteFailure, readBody, unavailable } from "@/lib/personalization/http";

export const runtime = "nodejs";

const id = z.string().min(1).max(160);
const requestSchema = z.object({
  surface: z.enum(["home", "collection", "discounts", "new_catalogs"]).optional(),
  savedProductIds: z.array(id).max(300).optional(),
  excludeIds: z.array(id).max(100).optional(),
  limit: z.number().int().min(1).max(12).optional(),
  catalogIds: z.array(id).max(20).optional(),
});

export async function POST(request: Request) {
  const g = await guard(request);
  if (g.response) return g.response;
  const b = await readBody(request);
  if (b.response) return b.response;
  const parsed = requestSchema.safeParse(b.body);
  if (!parsed.success) return badRequest();
  try {
    return json(200, await getRecommendationsWithState(g.account, parsed.data));
  } catch (err) {
    logRouteFailure("recommendations", err);
    return unavailable();
  }
}
