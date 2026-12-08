import { describe, expect, it } from "vitest";
import {
  createMemoryPreferenceKv,
  getPreferredStoreId,
  setPreferredStoreId,
  PreferredStoreError,
} from "@/lib/stores";
import { kvFromAuthStore } from "@/lib/stores/preferred";
import type { Store } from "@/lib/auth/store";

const KOPER = "despar-koper-ankaranska-2";

describe("preferred store (C3/C4)", () => {
  it("persists only the store id under sparko:v2:pref:{accountId}:store", async () => {
    const kv = createMemoryPreferenceKv();
    await setPreferredStoreId({ id: "r_aaa111" }, KOPER, kv);
    expect([...kv.dump().entries()]).toEqual([["sparko:v2:pref:r_aaa111:store", KOPER]]);
    expect(await getPreferredStoreId("r_aaa111", kv)).toBe(KOPER);
  });

  it("isolates accounts", async () => {
    const kv = createMemoryPreferenceKv();
    await setPreferredStoreId("r_aaa111", KOPER, kv);
    expect(await getPreferredStoreId("r_bbb222", kv)).toBeNull();
    await setPreferredStoreId("r_bbb222", null, kv);
    expect(await getPreferredStoreId("r_aaa111", kv)).toBe(KOPER);
    await setPreferredStoreId("r_aaa111", null, kv);
    expect(await getPreferredStoreId("r_aaa111", kv)).toBeNull();
    expect(kv.dump().size).toBe(0);
  });

  it("rejects unknown stores and malformed ids; stale stored ids read as null", async () => {
    const kv = createMemoryPreferenceKv();
    await expect(setPreferredStoreId("r_aaa111", "spar-letaliska-26", kv)).rejects.toBeInstanceOf(PreferredStoreError);
    await expect(setPreferredStoreId("r_aaa111", "../x", kv)).rejects.toMatchObject({ code: "unknown_store" });
    await expect(getPreferredStoreId("bad:id", kv)).rejects.toMatchObject({ code: "invalid_account" });
    await kv.set(kv.key("r_aaa111"), "removed-store");
    expect(await getPreferredStoreId("r_aaa111", kv)).toBeNull();
  });

  it("maps onto the auth store key namespace with an isolated prefix", async () => {
    const calls: unknown[][] = [];
    const fake: Store = {
      key: (...p) => "test-prefix:" + p.join(":"),
      pipeline: async () => [],
      run: async (...c) => {
        calls.push(c);
        return c[0] === "GET" ? KOPER : "OK";
      },
    };
    const kv = kvFromAuthStore(fake);
    await setPreferredStoreId("r_aaa111", KOPER, kv);
    expect(await getPreferredStoreId("r_aaa111", kv)).toBe(KOPER);
    expect(calls).toEqual([
      ["SET", "test-prefix:pref:r_aaa111:store", KOPER, "EX", 180 * 86_400],
      ["GET", "test-prefix:pref:r_aaa111:store"],
    ]);
  });
});
