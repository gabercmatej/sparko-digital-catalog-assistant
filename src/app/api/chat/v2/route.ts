/**
 * /api/chat/v2 — SPARko Chat V2. 404 when CHAT_V2_MODE is off, or (per request) when the signed-in account is not eligible.
 * POST streams EngineEvents as SSE (see ./handler.ts). GET is the client's engine probe ({ engine: "v2" | "v1" }, same
 * rule as POST), so the client can never pick V2 for an account the server would refuse.
 */
import { isV2Enabled } from "@/lib/assistant/v2/config";
import { defaultDeps, handleV2, probeV2 } from "./handler";

export const runtime = "nodejs";
/** Upper bound for one streamed turn on Vercel (S7 R4 #4); the SSE heartbeat keeps idle proxies from cutting it earlier. */
export const maxDuration = 60;

const notFound = () => new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request): Promise<Response> {
  // Checked before anything else is loaded: with CHAT_V2_MODE off this route does not exist.
  if (!isV2Enabled(process.env)) return notFound();
  return handleV2(request, await defaultDeps());
}

export async function GET(): Promise<Response> {
  if (!isV2Enabled(process.env)) return notFound();
  return probeV2(await defaultDeps());
}
