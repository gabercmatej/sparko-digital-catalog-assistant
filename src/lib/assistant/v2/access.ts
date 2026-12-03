/**
 * Server-side Chat V2 access rule. Pure: reads only the account and the env object it is given.
 *
 * CHAT_V2_MODE
 *   off       — nobody (default in production when unset; also any unknown value: fail closed)
 *   internal  — admin accounts + usernames listed in CHAT_V2_INTERNAL
 *   allowlist — internal + usernames listed in CHAT_V2_ALLOWLIST
 *   all       — every authenticated account
 *
 * Development compatibility: when CHAT_V2_MODE is unset and NODE_ENV !== "production", the old CHAT_V2_ENABLED=1
 * switch still means "all". In production CHAT_V2_ENABLED is ignored.
 *
 * Lists are comma/whitespace separated and matched with the same folding as sign-in (foldUsername: NFKD, strip
 * combining marks, trim, lower-case). Nothing the client sends is an input here.
 */
import { foldUsername } from "@/lib/auth/accounts";

export type ChatV2Mode = "off" | "internal" | "allowlist" | "all";
export type ChatEngineChoice = "v2" | "v1";
/** The part of an authenticated Account this rule needs. */
export type V2AccessAccount = { username: string; role: "reviewer" | "admin" | (string & {}) };

type Env = Record<string, string | undefined>;
const MODES: readonly ChatV2Mode[] = ["off", "internal", "allowlist", "all"];

export function resolveV2Mode(env: Env = process.env): ChatV2Mode {
  const raw = (env.CHAT_V2_MODE ?? "").trim().toLowerCase();
  if (raw) return (MODES as readonly string[]).includes(raw) ? (raw as ChatV2Mode) : "off";
  if (env.NODE_ENV !== "production" && env.CHAT_V2_ENABLED === "1") return "all";
  return "off";
}

export function parseUserList(value: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (value ?? "").split(/[\s,;]+/)) {
    const f = foldUsername(part);
    if (f) out.add(f);
  }
  return out;
}

function isInternal(account: V2AccessAccount, env: Env): boolean {
  return account.role === "admin" || parseUserList(env.CHAT_V2_INTERNAL).has(foldUsername(account.username));
}

/** "v2" only when the signed-in account is eligible under CHAT_V2_MODE; everything else (incl. no account) is "v1". */
export function resolveChatEngine(account: V2AccessAccount | null | undefined, env: Env = process.env): ChatEngineChoice {
  if (!account || typeof account.username !== "string") return "v1";
  switch (resolveV2Mode(env)) {
    case "all":
      return "v2";
    case "allowlist":
      return isInternal(account, env) || parseUserList(env.CHAT_V2_ALLOWLIST).has(foldUsername(account.username)) ? "v2" : "v1";
    case "internal":
      return isInternal(account, env) ? "v2" : "v1";
    default:
      return "v1";
  }
}
