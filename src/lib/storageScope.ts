/**
 * Server-only: the opaque per-account localStorage scope (WP0 privacy fix). Imported only by the (app) server layout.
 *
 * scope = base64url(first 16 bytes of HMAC-SHA-256(SPARKO_AUTH_SECRET, "sparko:storage-scope:v1:" + accountId))
 *
 * - Non-reversible and keyed: without the server secret nobody can map a scope back to an account id or compute the
 *   scope of another account. It contains no username, id or other PII.
 * - Stable per account (same secret ⇒ same scope on every login, refresh and device), so a reviewer's own data is found
 *   again after logout → login. Rotating the secret starts every account with an empty local state (old keys stay
 *   unread in the browser; they are never assigned to anyone).
 * - The secret is the session secret (authSecret()), domain-separated by CONTEXT. A valid session cannot exist without
 *   it (authBackend() disables sign-in), so the unkeyed SHA-256 fallback is a defensive branch only.
 */
import { createHash, createHmac } from "node:crypto";

// Server-only guard (the `server-only` package is not a dependency): importing this from client code must fail loudly.
if (typeof window !== "undefined") {
  throw new Error("src/lib/storageScope.ts is server-only and must not be imported by client code.");
}

const CONTEXT = "sparko:storage-scope:v1:";

export function storageScopeFor(accountId: string, secret: string | null): string {
  const digest = secret
    ? createHmac("sha256", secret).update(CONTEXT + accountId).digest()
    : createHash("sha256").update(CONTEXT + accountId).digest();
  return digest.subarray(0, 16).toString("base64url");
}
