/**
 * /api/chat/v2 — SPARko Chat V2 (dev-only, 404 unless CHAT_V2_ENABLED=1 and NODE_ENV !== "production").
 * POST streams EngineEvents as SSE (see ./handler.ts). GET is the client's flag probe (200 only when enabled and
 * signed in), so the dev-only switch in src/components/chat/v2 can never turn on where the route does not exist.
 */
import { isV2Enabled } from "@/lib/assistant/v2/config";
import { defaultDeps, handleV2, probeV2 } from "./handler";

export const runtime = "nodejs";

const notFound = () => new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request): Promise<Response> {
  // Checked before anything else is loaded: in production this route does not exist.
  if (!isV2Enabled(process.env)) return notFound();
  return handleV2(request, await defaultDeps());
}

export async function GET(): Promise<Response> {
  if (!isV2Enabled(process.env)) return notFound();
  return probeV2(await defaultDeps());
}
