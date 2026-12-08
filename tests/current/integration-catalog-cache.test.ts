/**
 * A-16: versioned /api/catalog responses are private and fresh for one day (not immutable for a year); the ETag still
 * identifies the content and a matching If-None-Match is a 304.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/server", () => ({
  getSessionState: async () => ({ sid: "s", slot: 0, account: { id: "acc", username: "t", role: "reviewer" } }),
  hasValidSession: async () => true,
  storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503 }),
}));

const { catalogPayloadResponse } = await import("@/lib/catalog/payloadResponse");
const { catalogPayload } = await import("@/lib/catalog/clientPayload");

const url = (q = "") => `https://sparko.test/api/catalog${q}`;

describe("catalog payload caching (A-16)", () => {
  const { hash } = catalogPayload("current");

  it("a versioned URL is private, max-age one day, never immutable; the ETag is the content hash", async () => {
    const r = await catalogPayloadResponse(new Request(url(`?v=${hash}`)), "current");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(r.headers.get("cache-control")).not.toMatch(/immutable/);
    expect(r.headers.get("etag")).toBe(`"${hash}"`);
    expect((await r.text()).length).toBeGreaterThan(1000);
  });

  it("an unversioned or stale-version URL must revalidate", async () => {
    for (const q of ["", "?v=deadbeef"]) {
      const r = await catalogPayloadResponse(new Request(url(q)), "current");
      expect(r.headers.get("cache-control")).toBe("private, no-cache");
    }
  });

  it("If-None-Match with the current ETag is a 304 without a body; another ETag gets the full body", async () => {
    const hit = await catalogPayloadResponse(new Request(url(`?v=${hash}`), { headers: { "if-none-match": `W/"x", "${hash}"` } }), "current");
    expect(hit.status).toBe(304);
    expect(await hit.text()).toBe("");
    expect(hit.headers.get("etag")).toBe(`"${hash}"`);
    const miss = await catalogPayloadResponse(new Request(url(), { headers: { "if-none-match": `"old"` } }), "current");
    expect(miss.status).toBe(200);
  });
});
