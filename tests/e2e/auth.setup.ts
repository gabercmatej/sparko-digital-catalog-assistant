import { expect, test as setup } from "@playwright/test";
import {
  AUTH_STATE_FILE,
  E2E_ADMIN,
  E2E_ADMIN_PASSWORD,
  E2E_REVIEWER,
  E2E_REVIEWER_PASSWORD,
  E2E_V2_INTERNAL_PASSWORD,
  E2E_V2_INTERNAL_USER,
  e2eStore,
  provisionAccount,
  V2_INTERNAL_STATE_FILE,
} from "./auth-credentials";

setup("provision test accounts, activate reviewer and save session", async ({ request, baseURL, playwright }) => {
  // Safety: only ever provision the throwaway fake store behind a local server.
  const host = new URL(baseURL!).hostname;
  expect(["localhost", "127.0.0.1", "[::1]"], `refusing to provision against ${host}`).toContain(host);

  const store = e2eStore();
  await store.run("FLUSHALL");
  const reviewer = await provisionAccount(store, E2E_REVIEWER, "reviewer", E2E_REVIEWER_PASSWORD);
  await provisionAccount(store, E2E_ADMIN, "admin", E2E_ADMIN_PASSWORD);

  // Real activation flow: link -> cookie -> password sign-in.
  const link = await request.get(`/aktivacija?token=${reviewer.token}`, { maxRedirects: 0 });
  expect(link.status()).toBe(307);
  const res = await request.post("/api/auth/login", {
    data: { identifier: E2E_REVIEWER, password: E2E_REVIEWER_PASSWORD, next: "/domov" },
    headers: { "x-forwarded-for": "10.99.0.1", Origin: new URL(baseURL!).origin },
  });
  expect(res.status(), await res.text()).toBe(200);
  const state = await request.storageState({ path: AUTH_STATE_FILE });
  const names = state.cookies.map((c) => c.name);
  expect(names).toContain("sparko_session");
  expect(names).toContain("sparko_device");

  // A second reviewer listed in CHAT_V2_INTERNAL (release-v2 specs), activated in its own "browser".
  const internal = await provisionAccount(store, E2E_V2_INTERNAL_USER, "reviewer", E2E_V2_INTERNAL_PASSWORD);
  const other = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { "x-forwarded-for": "10.99.0.2", Origin: new URL(baseURL!).origin } });
  try {
    expect((await other.get(`/aktivacija?token=${internal.token}`, { maxRedirects: 0 })).status()).toBe(307);
    const r2 = await other.post("/api/auth/login", { data: { identifier: E2E_V2_INTERNAL_USER, password: E2E_V2_INTERNAL_PASSWORD, next: "/domov" } });
    expect(r2.status(), await r2.text()).toBe(200);
    await other.storageState({ path: V2_INTERNAL_STATE_FILE });
  } finally {
    await other.dispose();
  }
});
