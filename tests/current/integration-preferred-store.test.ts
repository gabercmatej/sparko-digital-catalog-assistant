/**
 * A-09 (S7 final integration): /api/stores/preferred is 404 while the store-finder flag is off;
 * deleteAllPersonalization also deletes the preferred-store key; the key has the personalization retention TTL.
 * In-memory stores only (never a real Upstash database).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Store } from "@/lib/auth/store";
import { RETENTION_DAYS } from "@/lib/personalization/store";
import { createMemoryPreferenceKv, kvFromAuthStore, PREFERRED_STORE_TTL_SECONDS, setPreferredStoreId } from "@/lib/stores/preferred";
import { makeRepo } from "./helpers/personalization";

vi.mock("@/lib/auth/server", async () => {
  const origin = await vi.importActual<typeof import("@/lib/auth/origin")>("@/lib/auth/origin");
  return {
    ...origin,
    getSessionState: async () => ({ sid: "s", slot: 0, account: { id: "acc-pref", username: "t", role: "reviewer" } }),
    storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503 }),
  };
});

const route = await import("@/app/api/stores/preferred/route");
const { deleteAllPersonalization, setEnabled } = await import("@/lib/personalization");

const HOST = "sparko.test";
const put = (body: unknown) =>
  new Request(`https://${HOST}/api/stores/preferred`, {
    method: "PUT",
    headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const KOPER = "despar-koper-ankaranska-2";

afterEach(() => vi.unstubAllEnvs());

describe("A-09 /api/stores/preferred behind the store-finder flag", () => {
  it("GET and PUT are 404 when the flag is off (default)", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "");
    expect((await route.GET()).status).toBe(404);
    expect((await route.PUT(put({ storeId: KOPER }))).status).toBe(404);
  });

  it("with the flag on the route is live (here: no durable store configured => 503, not 404)", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_STORE_FINDER", "on");
    expect((await route.GET()).status).toBe(503);
    expect((await route.PUT(put({ storeId: KOPER }))).status).toBe(503);
  });
});

describe("A-09 preferred-store key retention and deletion", () => {
  it("SET carries EX = personalization retention (180 days)", async () => {
    expect(PREFERRED_STORE_TTL_SECONDS).toBe(RETENTION_DAYS * 86_400);
    const calls: unknown[][] = [];
    const fake: Store = { key: (...p) => "t:" + p.join(":"), pipeline: async () => [], run: async (...c) => (calls.push(c), "OK") };
    await setPreferredStoreId("acc-pref", KOPER, kvFromAuthStore(fake));
    expect(calls).toEqual([["SET", "t:pref:acc-pref:store", KOPER, "EX", RETENTION_DAYS * 86_400]]);
  });

  it("deleteAllPersonalization removes the profile AND pref:<id>:store, and leaves other accounts alone", async () => {
    const { redis, deps } = makeRepo();
    const kv = createMemoryPreferenceKv();
    const A = { id: "acc-a" };
    await setEnabled(A, true, deps());
    await setPreferredStoreId(A, KOPER, kv);
    await setPreferredStoreId("acc-b", KOPER, kv);
    expect(redis.keys().length).toBeGreaterThan(0);
    await deleteAllPersonalization(A, { ...deps(), preferenceKv: kv });
    expect(redis.keys()).toEqual([]);
    expect([...kv.dump().keys()]).toEqual(["sparko:v2:pref:acc-b:store"]);
  });

  it("deletes the key even when there is no personalization repo", async () => {
    const kv = createMemoryPreferenceKv();
    await setPreferredStoreId("acc-a", KOPER, kv);
    await deleteAllPersonalization({ id: "acc-a" }, { repo: null, preferenceKv: kv });
    expect(kv.dump().size).toBe(0);
  });
});
