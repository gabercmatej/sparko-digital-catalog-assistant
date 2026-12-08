/** C3 wiring (S7 final integration): personalization reads Lead 4's preferred store only with the store finder on. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPreferredStoreIdForPersonalization } from "@/lib/personalization/storeAdapter";

afterEach(() => vi.unstubAllEnvs());

describe("C3 wiring: personalization reads the preferred store only with the store finder on", () => {
  it("flag off => null without touching the store", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "");
    expect(await getPreferredStoreIdForPersonalization({ id: "acc-a" })).toBeNull();
  });
  it("flag on => reads Lead 4's store (no durable store here => rejects; callers map that to null)", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "on");
    await expect(getPreferredStoreIdForPersonalization({ id: "acc-a" })).rejects.toMatchObject({ code: "unavailable" });
  });
});
