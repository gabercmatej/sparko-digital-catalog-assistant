/**
 * S8 A-16 (Lead 5): the catalog payload is never readable without a session and never cacheable by a shared cache, and
 * a new dataset cannot be masked by a cached old payload (the URL version is the content hash of the body served).
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ state: null as unknown, valid: false }));
vi.mock("@/lib/auth/server", () => ({
  getSessionState: async () => auth.state,
  hasValidSession: async () => auth.valid,
  storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } }),
}));

const { catalogPayloadResponse } = await import("@/lib/catalog/payloadResponse");
const { catalogPayload, catalogVersion } = await import("@/lib/catalog/clientPayload");

const url = (path: string, q = "") => `https://sparko.test${path}${q}`;
const KINDS = [
  ["current", "/api/catalog"],
  ["historical", "/api/catalog/historical"],
] as const;
const signedIn = { sid: "s", slot: 0, account: { id: "acc", username: "t", role: "reviewer" } };

describe("catalog payload: no session, no shared caching (A-16)", () => {
  beforeEach(() => {
    auth.state = null;
    auth.valid = false;
  });

  it.each(KINDS)("%s: without a session the answer is 401, no-store and carries no catalog data", async (kind, path) => {
    const { hash, body } = catalogPayload(kind);
    for (const q of ["", `?v=${catalogVersion()}`]) {
      for (const headers of [{}, { "if-none-match": `"${hash}"` }] as Record<string, string>[]) {
        const r = await catalogPayloadResponse(new Request(url(path, q), { headers }), kind);
        expect(r.status).toBe(401);
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect(r.headers.get("etag")).toBeNull();
        const text = await r.text();
        expect(text.length).toBeLessThan(200);
        expect(body.startsWith(text)).toBe(false);
      }
    }
  });

  it.each(KINDS)("%s: a session that is no longer valid is treated as signed out", async (kind, path) => {
    auth.state = signedIn;
    auth.valid = false;
    const r = await catalogPayloadResponse(new Request(url(path, `?v=${catalogVersion()}`)), kind);
    expect(r.status).toBe(401);
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it.each(KINDS)("%s: every signed-in answer (200 and 304) is private and varies by cookie", async (kind, path) => {
    auth.state = signedIn;
    auth.valid = true;
    const { hash } = catalogPayload(kind);
    for (const [q, headers] of [
      ["", {}],
      [`?v=${catalogVersion()}`, {}],
      [`?v=${catalogVersion()}`, { "if-none-match": `"${hash}"` }],
    ] as const) {
      const r = await catalogPayloadResponse(new Request(url(path, q), { headers }), kind);
      const cc = r.headers.get("cache-control") ?? "";
      expect(cc.startsWith("private")).toBe(true);
      expect(cc).not.toMatch(/public|s-maxage|immutable|stale-while-revalidate/);
      expect(r.headers.get("vary")).toMatch(/cookie/i);
    }
  });
});

describe("catalog payload: a new dataset cannot be masked by a cached old one (A-16)", () => {
  beforeEach(() => {
    auth.state = signedIn;
    auth.valid = true;
  });

  it("the URL version is built from the content hash of exactly the bodies served", () => {
    const c = catalogPayload("current");
    const h = catalogPayload("historical");
    const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
    expect(c.hash).toBe(sha(c.body));
    expect(h.hash).toBe(sha(h.body));
    expect(catalogVersion()).toBe(`${c.hash}-${h.hash}`);
    // Any change of the served body changes the version, so the browser asks for a URL it has never cached.
    expect(sha(c.body.replace(/.$/, " }"))).not.toBe(c.hash);
  });

  it.each(KINDS)("%s: an old version (cached by the browser under its own URL) is never answered as fresh", async (kind, path) => {
    const old = "0123456789ab-ba9876543210";
    const r = await catalogPayloadResponse(new Request(url(path, `?v=${old}`)), kind);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("private, no-cache");
    expect(await r.text()).toBe(catalogPayload(kind).body);
    // An ETag of an older body is not a match: the new body is sent.
    const r2 = await catalogPayloadResponse(new Request(url(path, `?v=${old}`), { headers: { "if-none-match": `"0123456789ab"` } }), kind);
    expect(r2.status).toBe(200);
  });
});
