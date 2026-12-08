import { catalogPayloadResponse } from "@/lib/catalog/payloadResponse";

export async function GET(req: Request): Promise<Response> {
  return catalogPayloadResponse(req, "historical");
}
