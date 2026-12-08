/**
 * TEST-ONLY credentials and helpers for the Playwright-started server. None of these are real
 * secrets; the server and the store they talk to exist only for the duration of the test run.
 */
import { createAccount, generatePassword, issueActivationToken, type Account } from "../../src/lib/auth/accounts";
import { hashPassword } from "../../src/lib/auth/password";
import { createStore, type Store } from "../../src/lib/auth/store";

/** Port of the Playwright-started `next start` (S7: 3200-3209 are reserved for E2E on the shared machine). */
export const E2E_PORT = Number(process.env.E2E_PORT ?? 3200);
/** The fake Upstash listens next to the app (E2E_PORT + 1) so parallel runs on other ports never share a store. */
export const E2E_UPSTASH_PORT = Number(process.env.E2E_UPSTASH_PORT ?? E2E_PORT + 1);
export const E2E_UPSTASH_URL = `http://127.0.0.1:${E2E_UPSTASH_PORT}`;
/**
 * The suite runner (scripts/e2e/run.mjs) gives every matrix entry a random token, and the fake store refuses any other
 * one: a concurrent ad-hoc run on the shared machine that reuses this port can then never write into this run's store.
 */
export const E2E_UPSTASH_TOKEN = process.env.E2E_UPSTASH_TOKEN || "fake-token";
/** Isolated per-port key prefix (never the production `sparko:v2:` prefix). */
export const E2E_STORE_PREFIX = `e2e:${E2E_PORT}:`;
export const E2E_SECRET = "e2e-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz";

export const E2E_REVIEWER = "e2e-reviewer";
export const E2E_REVIEWER_PASSWORD = "e2e-Reviewer-Pass-2026";
export const E2E_ADMIN = "e2e-admin";
export const E2E_ADMIN_PASSWORD = "e2e-Admin-Pass-2026";

export const AUTH_STATE_FILE = "playwright/.auth/state.json";

/** CHAT_V2_MODE of the Playwright-started server (off | internal | allowlist | all). */
export const E2E_CHAT_V2_MODE = (process.env.E2E_CHAT_V2_MODE ?? "internal").trim().toLowerCase();
/** Chat V2 answer pipeline of the Playwright server (CHAT_V2_PIPELINE): "legacy" (default) or "core" (R4, S7). */
export const E2E_CHAT_V2_PIPELINE: "legacy" | "core" =
  (process.env.E2E_CHAT_V2_PIPELINE ?? "legacy").trim().toLowerCase() === "core" ? "core" : "legacy";
/** A reviewer-role username listed in CHAT_V2_INTERNAL (eligible in internal mode although not an admin). */
export const E2E_V2_INTERNAL_USER = "e2e-v2-internal";
export const E2E_V2_INTERNAL_PASSWORD = "e2e-V2-Internal-Pass-2026";
export const V2_INTERNAL_STATE_FILE = "playwright/.auth/v2-internal.json";

export function e2eStore(): Store {
  return createStore({ url: E2E_UPSTASH_URL, token: E2E_UPSTASH_TOKEN, prefix: E2E_STORE_PREFIX });
}

// Fast scrypt parameters (the app verifies with the parameters stored in the hash).
export const fastHash = (password: string) => hashPassword(password, { N: 2 ** 14, r: 8, p: 1 });

export async function provisionAccount(
  store: Store,
  username: string,
  role: "reviewer" | "admin",
  password = generatePassword(),
): Promise<{ account: Account; password: string; token: string | null }> {
  const account = await createAccount(store, { username, role, passwordHash: await fastHash(password) });
  if (!account) throw new Error(`username already taken: ${username}`);
  const token = role === "reviewer" ? await issueActivationToken(store, account) : null;
  return { account, password, token };
}

export type Provisioned = Awaited<ReturnType<typeof provisionAccount>>;
