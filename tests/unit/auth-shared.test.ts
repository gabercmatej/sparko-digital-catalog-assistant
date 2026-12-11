/** Shared reviewer accounts: many browsers, password only, never admin; every other account keeps its restrictions. */
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, type NextFetchEvent } from "next/server";

const jar = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (n in jar.cookies ? { name: n, value: jar.cookies[n] } : undefined) }),
  headers: async () => new Headers(),
}));

import { createAccount, findAccountByUsername, generatePassword, setPasswordHash, setStatus } from "@/lib/auth/accounts";
import { authenticate } from "@/lib/auth/login";
import { hashPassword, setHashParamsForTests } from "@/lib/auth/password";
import { authBackend, requireAdmin } from "@/lib/auth/server";
import { SESSION_COOKIE, createSession, validateSession } from "@/lib/auth/session";
import type { Store } from "@/lib/auth/store";
import { proxy } from "@/proxy";
import { cmdCreate, parseArgs } from "../../scripts/auth/lib";
import { FakeRedis, FAKE_TOKEN, FAKE_URL, fakeFetch } from "../support/fake-upstash";
import { FAST, SECRET, freshIp, provision } from "./auth-helpers";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let redis = new FakeRedis();
vi.stubGlobal("fetch", ((i: RequestInfo | URL, init?: RequestInit) => fakeFetch(redis)(i, init)) as typeof fetch);
let store: Store;

beforeAll(() => setHashParamsForTests(FAST));
afterAll(() => {
  setHashParamsForTests(null);
  vi.unstubAllEnvs();
});
beforeEach(() => {
  redis = new FakeRedis();
  jar.cookies = {};
  for (const [k, v] of Object.entries({ UPSTASH_REDIS_REST_URL: FAKE_URL, UPSTASH_REDIS_REST_TOKEN: FAKE_TOKEN, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", SPARKO_AUTH_SECRET: SECRET, SPARKO_STORE_PREFIX: "sharedtest:" })) vi.stubEnv(k, v);
  store = authBackend()!.store;
});

async function makeShared() {
  const password = generatePassword();
  const account = (await createAccount(store, { username: "Skupni", role: "reviewer", passwordHash: await hashPassword(password, FAST), shared: true }))!;
  return { account, password };
}
const login = (username: string, password: string, deviceCredential: string | null = null) =>
  authenticate(store, { identifier: username, password, activationToken: null, deviceCredential }, { ip: freshIp() });
async function openBrowser(username: string, password: string) {
  const r = await login(username, password);
  if (!r.ok) throw new Error(r.code);
  return createSession(store, SECRET, r.account, r.device);
}
const valid = (s: string) => validateSession(store, SECRET, s, undefined);

describe("shared reviewer account", () => {
  it("is signed in from several browsers at once, with no link and no device credential", async () => {
    const { password } = await makeShared();
    const sessions = [];
    for (let i = 0; i < 4; i++) sessions.push(await openBrowser("skupni", password));
    for (const s of sessions) expect((await valid(s))?.account.role).toBe("reviewer");
    expect(new Set(sessions).size).toBe(4);
  });

  it("still needs the right password, and revoke / password change end every session", async () => {
    const { account, password } = await makeShared();
    expect(await login("Skupni", "napačno")).toMatchObject({ ok: false, code: "invalid" });
    const a = await openBrowser("Skupni", password);
    await setPasswordHash(store, account.id, await hashPassword("novo-geslo-123", FAST));
    expect(await valid(a)).toBeNull();
    const b = await openBrowser("Skupni", "novo-geslo-123");
    await setStatus(store, account.id, "revoked");
    expect(await valid(b)).toBeNull();
    expect(await login("Skupni", "novo-geslo-123")).toMatchObject({ ok: false, code: "revoked" });
  });

  it("removing the flag ends its unbound sessions", async () => {
    const { account, password } = await makeShared();
    const s = await openBrowser("Skupni", password);
    await store.run("HSET", store.key("acct", account.id), "shared", "0");
    expect(await valid(s)).toBeNull();
  });

  it("has no admin access server-side (page, admin API, route guard); the app itself works", async () => {
    const { password } = await makeShared();
    const session = await openBrowser("Skupni", password);
    const call = (path: string, method = "GET") =>
      proxy(new NextRequest(`http://localhost:3100${path}`, { method, headers: { cookie: `${SESSION_COOKIE}=${session}` } }), { waitUntil: () => {} } as unknown as NextFetchEvent);
    expect(new URL((await call("/skrbnik")).headers.get("location")!, "http://x").pathname).not.toBe("/skrbnik");
    expect((await call("/api/admin/accounts")).status).toBe(403);
    expect((await call("/api/admin/accounts/r_x", "POST")).status).toBe(403);
    expect((await call("/domov")).status).toBe(200);
    jar.cookies = { [SESSION_COOKIE]: session };
    expect((await requireAdmin()).response?.status).toBe(403);
  });
});

describe("other accounts are unaffected", () => {
  it("a normal reviewer still needs activation and stays bound to one browser", async () => {
    const p = await provision(store, "Navadni");
    expect(await login("Navadni", p.password)).toMatchObject({ ok: false, code: "not_activated" });
    const r = await authenticate(store, { identifier: "Navadni", password: p.password, activationToken: p.token, deviceCredential: null }, { ip: freshIp() });
    if (!r.ok) throw new Error(r.code);
    expect(await login("Navadni", p.password)).toMatchObject({ ok: false, code: "device_limit" });
    const s = await createSession(store, SECRET, r.account, r.device);
    expect(await validateSession(store, SECRET, s, r.deviceCredential!)).not.toBeNull();
    expect(await valid(s)).toBeNull();
  });

  it("an unbound session of a normal reviewer is rejected", async () => {
    const p = await provision(store, "Navadni");
    expect(await valid(await createSession(store, SECRET, p.account, null))).toBeNull();
  });

  it("an admin can never be shared", async () => {
    await expect(createAccount(store, { username: "X", role: "admin", passwordHash: "h", shared: true })).rejects.toThrow();
    const a = await provision(store, "Skrbnik", "admin");
    await store.run("HSET", store.key("acct", a.account.id), "shared", "1");
    expect((await findAccountByUsername(store, "Skrbnik"))?.shared).toBeUndefined();
  });
});

describe("provisioning --shared", () => {
  it("creates without a link, refuses admins and --rotate, never converts an existing account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sparko-shared-"));
    try {
      const run = (out: string, ...argv: string[]) =>
        cmdCreate(parseArgs(["create", ...argv, "--base-url", "https://example.test", "--out", join(dir, out)]), store, { log: () => {}, hash: FAST });
      await run("a.txt", "--reviewer", "Skupni", "--shared");
      const acc = await findAccountByUsername(store, "Skupni");
      expect(acc).toMatchObject({ role: "reviewer", shared: true, actHash: null });
      expect(readFileSync(join(dir, "a.txt"), "utf8")).not.toContain("aktivacija");
      await expect(run("b.txt", "--admin", "A", "--shared")).rejects.toThrow(/--shared/);
      await expect(run("c.txt", "--reviewer", "Skupni", "--shared", "--rotate")).rejects.toThrow(/--shared/);
      await provision(store, "Navadni");
      await run("d.txt", "--reviewer", "Navadni", "--shared");
      expect((await findAccountByUsername(store, "Navadni"))?.shared).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
