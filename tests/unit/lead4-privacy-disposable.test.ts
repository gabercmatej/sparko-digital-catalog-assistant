/** S8 Lead 4 (S7 finding A-10): delete-disposable also erases the account's personalization keys. */
import { describe, expect, it } from "vitest";
import { deleteDisposable, revokeAccount } from "../../scripts/auth/lib";
import { setEnabled } from "@/lib/personalization";
import { profileRepo } from "@/lib/personalization/store";
import { kvFromAuthStore, setPreferredStoreId } from "@/lib/stores/preferred";
import { listStores } from "@/lib/stores/repository";
import { makeStore, provision } from "./auth-helpers";

describe("deleteDisposable erases personalization", () => {
  it("removes pers/pref keys of the disposable account only", async () => {
    const { store, redis } = makeStore();
    const other = await provision(store, "AlešP");
    const { account } = await provision(store, "s5disp-pers");
    const repo = profileRepo(store);
    for (const id of [account.id, other.account.id]) {
      await setEnabled({ id }, true, { repo, now: new Date("2026-10-28T11:00:00Z") });
      await setPreferredStoreId({ id }, listStores()[0].storeId, kvFromAuthStore(store));
    }
    const persKeys = (id: string) => redis.keys().filter((k) => k.includes(`pers:${id}:`) || k.includes(`pref:${id}:`));
    expect(persKeys(account.id)).toHaveLength(2);
    await revokeAccount(store, "s5disp-pers");
    const res = await deleteDisposable(store, "s5disp-pers");
    expect(res.keys).toBeGreaterThanOrEqual(2);
    expect(persKeys(account.id)).toEqual([]);
    expect(persKeys(other.account.id)).toHaveLength(2);
  });
});
