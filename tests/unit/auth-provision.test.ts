import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_DEVICES, claimDeviceSlot, findAccountByUsername, getAccount } from "@/lib/auth/accounts";
import {
  UsageError,
  buildEmailText,
  deleteDisposable,
  deriveUsername,
  onboardReviewer,
  resolveOnboardDir,
  revokeAccount,
} from "../../scripts/auth/lib";
import { FAST, dumpRedis, makeStore, provision } from "./auth-helpers";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sparko-onboard-"));
  tmpDirs.push(d);
  return d;
};

/** Fills every per-account key delete-disposable is expected to remove. */
async function seedAccountKeys(store: ReturnType<typeof makeStore>["store"], id: string) {
  await claimDeviceSlot(store, id, "devhash");
  await store.run("HSET", store.key("stats", id), "visits", 3, "lastSeen", 1);
  await store.run("RPUSH", store.key("visits", id), "1", "2");
  await store.run("SET", store.key("active", id), "1");
}

describe("revoke", () => {
  it("sets status revoked and bumps gen", async () => {
    const { store } = makeStore();
    const { account } = await provision(store, "s5disp-a");
    const res = await revokeAccount(store, "s5disp-a");
    expect(res.line).toBe("revoked  s5disp-a: sessions ended");
    const after = await getAccount(store, account.id);
    expect(after?.status).toBe("revoked");
    expect(after?.gen).toBe(account.gen + 1);
  });

  it("notes an already revoked account without changing it", async () => {
    const { store } = makeStore();
    const { account } = await provision(store, "LidijaR");
    await revokeAccount(store, "LidijaR");
    const gen = (await getAccount(store, account.id))?.gen;
    const again = await revokeAccount(store, "lidijar");
    expect(again.alreadyRevoked).toBe(true);
    expect((await getAccount(store, account.id))?.gen).toBe(gen);
  });

  it("errors for a non-existent user", async () => {
    const { store } = makeStore();
    await expect(revokeAccount(store, "nobody")).rejects.toBeInstanceOf(UsageError);
  });
});

describe("delete-disposable", () => {
  it("refuses non-s5disp- usernames and leaves their keys intact", async () => {
    const { store, redis } = makeStore();
    const { account } = await provision(store, "LidijaR");
    await seedAccountKeys(store, account.id);
    await revokeAccount(store, "LidijaR");
    const before = dumpRedis(redis);
    await expect(deleteDisposable(store, "LidijaR")).rejects.toBeInstanceOf(UsageError);
    await expect(deleteDisposable(store, "S5DISP-x")).rejects.toBeInstanceOf(UsageError);
    expect(dumpRedis(redis)).toBe(before);
  });

  it("refuses an s5disp- account that is still active", async () => {
    const { store, redis } = makeStore();
    await provision(store, "s5disp-b");
    const before = dumpRedis(redis);
    await expect(deleteDisposable(store, "s5disp-b")).rejects.toThrow(/Revoke/);
    expect(dumpRedis(redis)).toBe(before);
  });

  it("refuses a missing account", async () => {
    const { store } = makeStore();
    await expect(deleteDisposable(store, "s5disp-none")).rejects.toBeInstanceOf(UsageError);
  });

  it("after revoke deletes exactly the account's keys and nothing else", async () => {
    const { store, redis } = makeStore();
    const other = await provision(store, "AlešP");
    await seedAccountKeys(store, other.account.id);
    await store.run("SET", store.key("sess", "xyz"), "keep");
    const before = dumpRedis(redis);

    const { account } = await provision(store, "s5disp-c");
    await seedAccountKeys(store, account.id);
    expect(MAX_DEVICES).toBe(1);
    const actHash = (await getAccount(store, account.id))?.actHash ?? "-";
    const mine = redis.keys().filter((k) => k.includes(account.id) || k === store.key("user", "s5disp-c") || k === store.key("act", actHash));
    expect(mine.length).toBeGreaterThanOrEqual(7);

    await revokeAccount(store, "s5disp-c");
    const res = await deleteDisposable(store, "s5disp-c");
    expect(res.line).toMatch(/^deleted {2}s5disp-c \(\d+ keys\)$/);
    expect(res.keys).toBe(7); // acct, user, act, dev, stats, visits, active

    expect(await findAccountByUsername(store, "s5disp-c")).toBeNull();
    for (const k of mine) expect(redis.keys()).not.toContain(k);
    expect(await store.run("SMEMBERS", store.key("accounts"))).toEqual([other.account.id]);
    expect(dumpRedis(redis)).toBe(before);
  });
});

describe("onboard", () => {
  it("derives usernames from display names", () => {
    expect(deriveUsername("Ime P.")).toBe("ImeP");
    expect(deriveUsername("Nina Š.")).toBe("NinaŠ");
  });

  it("email contains link, username, password and key Slovenian phrases", () => {
    const url = "https://example.test/aktivacija?token=TOK";
    const text = buildEmailText({ username: "ImeP", password: "pw-123", url, baseUrl: "https://example.test" });
    expect(text.split("\n")[0]).toBe("Zadeva: Dostop do aplikacije SPARko – osebno povabilo");
    for (const s of [url, "ImeP", "pw-123", "Moj katalog", "incognito", "24 urah", "zaupna", "število in čas obiskov", "[ime in e-pošta skrbnika]", "Lep pozdrav"]) {
      expect(text).toContain(s);
    }
    expect(buildEmailText({ username: "a", password: "b", url, baseUrl: "https://x", contact: "Maj, m@x.si" })).toContain("Maj, m@x.si");
  });

  it("refuses output directories inside the repo (except .secrets/)", () => {
    const repo = join(tmp(), "repo");
    expect(() => resolveOnboardDir(join(repo, "scripts"), "ImeP", repo)).toThrow(UsageError);
    expect(() => resolveOnboardDir(repo, "ImeP", repo)).toThrow(UsageError);
    expect(resolveOnboardDir(join(repo, ".secrets"), "ImeP", repo)).toContain(join(repo, ".secrets", "ImeP-"));
    expect(resolveOnboardDir(join(tmp(), "outside"), "ImeP", repo)).toContain("ImeP-");
  });

  it("writes credentials.txt and email.txt to a new private directory, refuses an existing account", async () => {
    const { store } = makeStore();
    const out = tmp();
    const now = new Date(2026, 11, 4, 10, 20, 30);
    const res = await onboardReviewer(store, { reviewer: "Nina Š.", outDir: out, repoRoot: join(out, "repo"), hash: FAST, now });
    expect(res.username).toBe("NinaŠ");
    expect(res.dir).toBe(join(out, "NinaŠ-20261204-102030"));
    expect(readdirSync(res.dir).sort()).toEqual(["credentials.txt", "email.txt"]);
    if (process.platform !== "win32") expect(statSync(join(res.dir, "credentials.txt")).mode & 0o777).toBe(0o600);

    const creds = readFileSync(join(res.dir, "credentials.txt"), "utf8");
    const email = readFileSync(join(res.dir, "email.txt"), "utf8");
    const password = /^Password: (.+)$/m.exec(creds)?.[1] ?? "";
    const url = /^Activation URL: (.+)$/m.exec(creds)?.[1] ?? "";
    expect(url).toMatch(/^https:\/\/sparko-digital-catalog-assistant\.vercel\.app\/aktivacija\?token=/);
    expect(email).toContain(password);
    expect(email).toContain(url);
    expect(email).toContain("NinaŠ");
    expect((await findAccountByUsername(store, "NinaŠ"))?.role).toBe("reviewer");

    await expect(onboardReviewer(store, { reviewer: "Nina Š.", outDir: out, repoRoot: join(out, "repo"), hash: FAST })).rejects.toThrow(/already exists/);
  });
});
