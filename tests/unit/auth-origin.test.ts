import { describe, expect, it } from "vitest";
import { requireSameOrigin, sameOrigin } from "@/lib/auth/server";

const req = (headers: Record<string, string>) => new Request("https://sparko.example/api/x", { method: "POST", headers: { host: "sparko.example", ...headers } });

describe("origin check for state-changing POSTs", () => {
  it("missing Origin (and no Sec-Fetch-Site) is rejected", async () => {
    expect(sameOrigin(req({}))).toBe(false);
    const res = requireSameOrigin(req({}));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toMatchObject({ code: "forbidden" });
  });
  it("foreign Origin is rejected, even with Sec-Fetch-Site same-origin spoofed", () => {
    expect(sameOrigin(req({ origin: "https://evil.example" }))).toBe(false);
    expect(sameOrigin(req({ origin: "https://evil.example", "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(requireSameOrigin(req({ origin: "https://evil.example" }))?.status).toBe(403);
  });
  it("malformed Origin is rejected", () => {
    expect(sameOrigin(req({ origin: "not a url" }))).toBe(false);
  });
  it("matching Origin is accepted", () => {
    expect(sameOrigin(req({ origin: "https://sparko.example" }))).toBe(true);
    expect(requireSameOrigin(req({ origin: "https://sparko.example" }))).toBeNull();
  });
  it("Origin honours x-forwarded-host", () => {
    expect(sameOrigin(req({ origin: "https://public.example", "x-forwarded-host": "public.example" }))).toBe(true);
  });
  it("absent Origin with Sec-Fetch-Site: same-origin is accepted; cross-site / none is not", () => {
    expect(sameOrigin(req({ "sec-fetch-site": "same-origin" }))).toBe(true);
    expect(requireSameOrigin(req({ "sec-fetch-site": "same-origin" }))).toBeNull();
    expect(sameOrigin(req({ "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(sameOrigin(req({ "sec-fetch-site": "none" }))).toBe(false);
  });
});
