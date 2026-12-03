/**
 * WP0 A3: per-account localStorage. Account A's saved products / conversations must never be shown to account B on
 * the same browser, across switch, logout → login, refresh and reopen; the pre-WP0 shared key is never assigned to
 * anyone and never destroyed; cross-tab events for another account's key are ignored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { products } from "@/lib/catalog";
import {
  LEGACY_QUARANTINE_KEY,
  LEGACY_STORAGE_KEY,
  isForeignSession,
  quarantineLegacy,
  SESSION_SCOPE_KEY,
  USER_KEY_PREFIX,
  userStorageKey,
} from "@/lib/store/persistence";
import { storageScopeFor } from "@/lib/storageScope";

type StoreModule = typeof import("@/lib/store/store");

class MemStorage implements Storage {
  map = new Map<string, string>();
  failSet = false;
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  setItem(k: string, v: string) {
    if (this.failSet) {
      const e = new Error("quota");
      e.name = "QuotaExceededError";
      throw e;
    }
    this.map.set(k, v);
  }
}

const SECRET = "test-secret-test-secret-test-secret-0123";
const A = storageScopeFor("r_aaaaaaaaaaaa", SECRET);
const B = storageScopeFor("r_bbbbbbbbbbbb", SECRET);
const P1 = products[0].id;
const P2 = products[1].id;

let mem: MemStorage;
let handlers: ((e: StorageEvent) => void)[];

/** A fresh module instance = a newly opened tab / reload (module state is lost, localStorage is not). */
async function freshStore(): Promise<StoreModule> {
  vi.resetModules();
  return import("@/lib/store/store");
}

function fireStorage(key: string | null, newValue: string | null = key === null ? null : mem.getItem(key)) {
  for (const h of handlers) h({ key, newValue } as StorageEvent);
}

beforeEach(() => {
  mem = new MemStorage();
  handlers = [];
  vi.stubGlobal("window", {
    localStorage: mem,
    setTimeout: globalThis.setTimeout,
    addEventListener: (type: string, fn: (e: StorageEvent) => void) => {
      if (type === "storage") handlers.push(fn);
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("storage scope (server)", () => {
  it("is stable per account, different between accounts, keyed by the secret and free of the account id", () => {
    expect(storageScopeFor("r_aaaaaaaaaaaa", SECRET)).toBe(A);
    expect(A).not.toBe(B);
    expect(storageScopeFor("r_aaaaaaaaaaaa", SECRET + "x")).not.toBe(A);
    expect(A).not.toContain("aaaaaaaaaaaa");
    expect(A).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(userStorageKey(A)).toBe(USER_KEY_PREFIX + A);
  });

  it("rejects missing or malformed scopes", () => {
    for (const bad of [null, undefined, "", "short", "has space in it 12345", "a".repeat(65), "../../etc/passwd/xxxxxx"]) {
      expect(userStorageKey(bad)).toBeNull();
    }
  });
});

describe("per-account store", () => {
  it("A → B → A: B never sees A's data, A gets it back", async () => {
    const s = await freshStore();
    s.hydrate(A);
    expect(s.saveProduct(P1, { toast: false })).toBe("saved");
    s.createConversation("A-pogovor");
    expect(s.getState().saved.map((i) => i.productId)).toEqual([P1]);

    s.hydrate(B);
    expect(s.getState().saved).toEqual([]);
    expect(s.getState().conversations).toEqual([]);
    s.saveProduct(P2, { toast: false });

    s.hydrate(A);
    expect(s.getState().saved.map((i) => i.productId)).toEqual([P1]);
    expect(s.getState().conversations.map((c) => c.title)).toEqual(["A-pogovor"]);

    s.hydrate(B);
    expect(s.getState().saved.map((i) => i.productId)).toEqual([P2]);
    expect(mem.getItem(userStorageKey(A)!)).not.toContain(P2);
    expect(mem.getItem(userStorageKey(B)!)).not.toContain(P1);
  });

  it("re-hydrating the same account is a no-op (no reload, no data loss)", async () => {
    const s = await freshStore();
    s.hydrate(A);
    s.saveProduct(P1, { toast: false });
    const before = s.getState();
    s.hydrate(A);
    expect(s.getState()).toBe(before);
  });

  it("logout clears memory and stops writing; the next login of another account starts empty", async () => {
    const s = await freshStore();
    s.hydrate(A);
    s.saveProduct(P1, { toast: false });
    const storedA = mem.getItem(userStorageKey(A)!);

    s.signOutStore();
    expect(s.getState().saved).toEqual([]);
    expect(s.getState().conversations).toEqual([]);
    expect(s.getState().hydrated).toBe(false);
    s.createConversation("po odjavi"); // nobody signed in: must not be persisted anywhere
    expect(mem.getItem(userStorageKey(A)!)).toBe(storedA);
    expect([...mem.map.keys()].filter((k) => k !== SESSION_SCOPE_KEY)).toEqual([userStorageKey(A)]);
    expect(mem.getItem(SESSION_SCOPE_KEY)).toBe(""); // logout is announced to other tabs, without any PII

    s.hydrate(B);
    expect(s.getState().saved).toEqual([]);
    expect(s.getState().conversations).toEqual([]);

    s.signOutStore();
    s.hydrate(A); // A logs in again: own data is back
    expect(s.getState().saved.map((i) => i.productId)).toEqual([P1]);
  });

  it("refresh / reopen hydrates the signed-in account from its own key", async () => {
    const first = await freshStore();
    first.hydrate(A);
    first.saveProduct(P1, { toast: false });
    first.hydrate(B);
    first.saveProduct(P2, { toast: false });

    const reopenedAsA = await freshStore();
    expect(reopenedAsA.getState().saved).toEqual([]); // nothing before hydrate
    reopenedAsA.hydrate(A);
    expect(reopenedAsA.getState().saved.map((i) => i.productId)).toEqual([P1]);

    const reopenedAsB = await freshStore();
    reopenedAsB.hydrate(B);
    expect(reopenedAsB.getState().saved.map((i) => i.productId)).toEqual([P2]);
  });

  it("an invalid scope yields an empty, unpersisted store", async () => {
    const s = await freshStore();
    s.hydrate("nope");
    s.createConversation("x");
    expect(mem.map.size).toBe(0);
  });

  it("cross-tab: reacts to its own key, ignores other accounts' keys and the legacy key", async () => {
    const s = await freshStore();
    s.hydrate(A);
    expect(handlers).toHaveLength(1);

    // Another tab (signed in as B) writes B's key: A's tab must not change.
    mem.setItem(userStorageKey(B)!, JSON.stringify({ v: 1, saved: [{ productId: P2, offerId: "x", savedAt: 1 }], conversations: [], activeConversationId: null, settings: {} }));
    const before = s.getState();
    fireStorage(userStorageKey(B));
    fireStorage(LEGACY_STORAGE_KEY);
    expect(s.getState()).toBe(before);
    expect(s.getState().saved).toEqual([]);

    // Another tab of A saves: A's tab picks it up.
    const other = await freshStore();
    vi.stubGlobal("window", { localStorage: mem, setTimeout: globalThis.setTimeout, addEventListener: () => {} });
    other.hydrate(A);
    other.saveProduct(P1, { toast: false });
    fireStorage(userStorageKey(A));
    expect(s.getState().saved.map((i) => i.productId)).toEqual([P1]);

    // After logout the old tab ignores even its former key.
    s.signOutStore();
    fireStorage(userStorageKey(A));
    expect(s.getState().saved).toEqual([]);
  });

  it("cross-tab account switch: a tab of A drops A's state when another tab signs in as B", async () => {
    const tab1 = await freshStore();
    tab1.hydrate(A);
    tab1.saveProduct(P1, { toast: false });
    expect(mem.getItem(SESSION_SCOPE_KEY)).toBe(A);
    const reload = vi.fn();
    tab1.onForeignSession(reload);

    // Tab 2: logout, then login as B (a new page load = fresh module, same localStorage).
    const tab2 = await freshStore();
    vi.stubGlobal("window", { localStorage: mem, setTimeout: globalThis.setTimeout, addEventListener: () => {} });
    tab2.hydrate(A);
    tab2.signOutStore();
    fireStorage(SESSION_SCOPE_KEY); // "" = logout reaches tab 1
    expect(reload).toHaveBeenCalledTimes(1);
    expect(tab1.getState().saved).toEqual([]);
    expect(tab1.getState().hydrated).toBe(false);

    const tab2b = await freshStore();
    tab2b.hydrate(B);
    expect(mem.getItem(SESSION_SCOPE_KEY)).toBe(B);

    // Tab 1 can no longer write anything (to A's key or anyone else's).
    const storedA = mem.getItem(userStorageKey(A)!);
    tab1.saveProduct(P2, { toast: false });
    tab1.createConversation("stale tab");
    expect(mem.getItem(userStorageKey(A)!)).toBe(storedA);
    expect(mem.getItem(userStorageKey(B)!) ?? "").not.toContain("stale tab");
  });

  it("cross-tab: a direct switch to B (no logout event seen) drops A; the same account in another tab does not", async () => {
    const tab1 = await freshStore();
    tab1.hydrate(A);
    tab1.saveProduct(P1, { toast: false });
    const reload = vi.fn();
    tab1.onForeignSession(reload);

    mem.setItem(SESSION_SCOPE_KEY, A); // another tab of A: unchanged value
    fireStorage(SESSION_SCOPE_KEY);
    expect(reload).not.toHaveBeenCalled();
    expect(tab1.getState().saved.map((i) => i.productId)).toEqual([P1]);

    fireStorage(SESSION_SCOPE_KEY, null); // storage cleared / key removed: no evidence of a switch
    expect(reload).not.toHaveBeenCalled();

    mem.setItem(SESSION_SCOPE_KEY, B);
    fireStorage(SESSION_SCOPE_KEY);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(tab1.getState().saved).toEqual([]);
  });

  it("recheckSession (focus / visibility) catches a switch whose storage event was missed", async () => {
    const tab1 = await freshStore();
    tab1.hydrate(A);
    const reload = vi.fn();
    tab1.onForeignSession(reload);
    expect(tab1.recheckSession()).toBe(false);
    mem.setItem(SESSION_SCOPE_KEY, B); // no event delivered (e.g. tab frozen in the background)
    expect(tab1.recheckSession()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(tab1.getState().hydrated).toBe(false);
    expect(tab1.recheckSession()).toBe(false); // already dropped: no repeated reloads
  });

  it("isForeignSession truth table", () => {
    expect(isForeignSession(A, A)).toBe(false);
    expect(isForeignSession(A, B)).toBe(true);
    expect(isForeignSession(A, "")).toBe(true);
    expect(isForeignSession(A, null)).toBe(false);
    expect(isForeignSession(null, B)).toBe(false);
  });

  it("hydrates only one storage listener across account switches", async () => {
    const s = await freshStore();
    s.hydrate(A);
    s.hydrate(B);
    s.signOutStore();
    s.hydrate(A);
    expect(handlers).toHaveLength(1);
  });
});

describe("legacy shared key sparko:v2", () => {
  const legacyPayload = JSON.stringify({
    v: 1,
    saved: [{ productId: "legacy-product", offerId: "o", savedAt: 1 }],
    conversations: [{ id: "c-legacy", kind: "user", title: "Stari pogovor", createdAt: 1, updatedAt: 1, messages: [] }],
    activeConversationId: null,
    settings: {},
  });

  it("is copied byte-for-byte (copy only), never assigned to the account that signs in", async () => {
    mem.setItem(LEGACY_STORAGE_KEY, legacyPayload);
    const s = await freshStore();
    s.hydrate(A);
    expect(s.getState().conversations).toEqual([]);
    expect(s.getState().saved).toEqual([]);
    expect(mem.getItem(LEGACY_QUARANTINE_KEY)).toBe(legacyPayload);
    expect(mem.getItem(LEGACY_STORAGE_KEY)).toBe(legacyPayload);
    s.createConversation("nov");
    expect(mem.getItem(LEGACY_QUARANTINE_KEY)).toBe(legacyPayload);
    s.hydrate(B);
    expect(s.getState().conversations).toEqual([]);
  });

  it("survives the new client intact, so a rollback to the pre-WP0 build finds its data (F-4)", async () => {
    mem.setItem(LEGACY_STORAGE_KEY, legacyPayload);
    const s = await freshStore();
    // The new client runs a full session: hydrate, write, switch account, sign out, hydrate again.
    s.hydrate(A);
    s.createConversation("nov");
    s.hydrate(B);
    s.signOutStore();
    s.hydrate(A);
    expect(quarantineLegacy(mem)).toBe("quarantined");
    // Rollback: the old build reads the shared key exactly as it left it.
    expect(mem.getItem(LEGACY_STORAGE_KEY)).toBe(legacyPayload);
    // The old build keeps writing to it after the rollback; a later re-deploy still never adopts or removes it.
    const afterRollback = JSON.stringify({ ...JSON.parse(legacyPayload), activeConversationId: "c-legacy" });
    mem.setItem(LEGACY_STORAGE_KEY, afterRollback);
    const again = await freshStore();
    again.hydrate(A);
    expect(again.getState().conversations.some((c) => c.id === "c-legacy")).toBe(false);
    expect(again.getState().saved).toEqual([]);
    expect(mem.getItem(LEGACY_STORAGE_KEY)).toBe(afterRollback);
    expect(mem.getItem(LEGACY_QUARANTINE_KEY)).toBe(legacyPayload);
  });

  it("is kept in place when the copy cannot be written (never destroyed)", () => {
    mem.setItem(LEGACY_STORAGE_KEY, legacyPayload);
    mem.failSet = true;
    expect(quarantineLegacy(mem)).toBe("kept");
    expect(mem.getItem(LEGACY_STORAGE_KEY)).toBe(legacyPayload);
    expect(mem.getItem(LEGACY_QUARANTINE_KEY)).toBeNull();
  });

  it("never overwrites an earlier, different quarantine", () => {
    mem.setItem(LEGACY_QUARANTINE_KEY, "older");
    mem.setItem(LEGACY_STORAGE_KEY, legacyPayload);
    expect(quarantineLegacy(mem)).toBe("kept");
    expect(mem.getItem(LEGACY_QUARANTINE_KEY)).toBe("older");
    expect(mem.getItem(LEGACY_STORAGE_KEY)).toBe(legacyPayload);
  });

  it("is a no-op without legacy data or storage", () => {
    expect(quarantineLegacy(mem)).toBe("none");
    expect(quarantineLegacy(null)).toBe("none");
    expect(mem.map.size).toBe(0);
  });
});
