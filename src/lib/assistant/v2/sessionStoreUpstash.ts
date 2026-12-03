/**
 * Upstash-backed SessionStore for chat v2 (shared by all server instances).
 *
 * Keys live under their own prefix (`sparko:chat2:`), never under the production account namespace
 * (`sparko:v2:`). Writes are an atomic compare-and-set on `v` done by one EVAL, so two concurrent turns of the
 * same conversation cannot both succeed. StoreError propagates; the engine already handles store failures.
 */
import { createStore, storeCredentials, type Env, type Store } from "@/lib/auth/store";
import type { SessionState, SessionStore } from "./contracts";
import { defaultSessionStore } from "./sessionStore";

export const CHAT2_PREFIX = "sparko:chat2:";
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

/**
 * KEYS[1] = state key; ARGV[1] = expected v ("" = key must not exist); ARGV[2] = JSON value; ARGV[3] = TTL seconds.
 * Returns 1 when written, 0 on conflict (including a missing key with a numeric expectation or unparsable stored JSON).
 */
export const CAS_SCRIPT = `local cur = redis.call('GET', KEYS[1])
if ARGV[1] == '' then
  if cur then return 0 end
else
  if not cur then return 0 end
  local ok, d = pcall(cjson.decode, cur)
  if not ok or type(d) ~= 'table' or tonumber(d.v) ~= tonumber(ARGV[1]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`;

export class UpstashSessionStore implements SessionStore {
  private readonly ttl: number;
  constructor(private readonly store: Store, opts: { ttlSeconds?: number } = {}) {
    this.ttl = opts.ttlSeconds && opts.ttlSeconds > 0 ? Math.floor(opts.ttlSeconds) : DEFAULT_TTL_SECONDS;
  }

  private key(userId: string, conversationId: string): string {
    return this.store.key("state", userId, conversationId);
  }

  async get(userId: string, conversationId: string): Promise<SessionState | null> {
    const raw = await this.store.run("GET", this.key(userId, conversationId));
    if (typeof raw !== "string") return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as SessionState) : null;
    } catch {
      return null;
    }
  }

  async put(userId: string, conversationId: string, state: SessionState, expectedV: number | null): Promise<"ok" | "conflict"> {
    const res = await this.store.run(
      "EVAL",
      CAS_SCRIPT,
      1,
      this.key(userId, conversationId),
      expectedV === null ? "" : expectedV,
      JSON.stringify(state),
      this.ttl,
    );
    return Number(res) === 1 ? "ok" : "conflict";
  }

  async delete(userId: string, conversationId: string): Promise<void> {
    await this.store.run("DEL", this.key(userId, conversationId));
  }
}

let cached: { sig: string; store: Store } | null = null;

/** The chat-v2 store, or null without credentials. Never uses the production `sparko:v2:` namespace. */
export function chat2Store(env: Env = process.env, fetchImpl?: typeof fetch): Store | null {
  const creds = storeCredentials(env);
  if (!creds) return null;
  let prefix = env.CHAT_V2_STORE_PREFIX?.trim() || CHAT2_PREFIX;
  if (prefix.startsWith("sparko:v2:") || !prefix.endsWith(":")) prefix = CHAT2_PREFIX;
  if (fetchImpl) return createStore({ ...creds, prefix, fetchImpl });
  const sig = `${creds.url}\n${creds.token}\n${prefix}`;
  if (cached?.sig !== sig) cached = { sig, store: createStore({ ...creds, prefix }) };
  return cached.store;
}

/** Upstash when configured, otherwise the in-process store. */
export function selectSessionStore(env: Env = process.env): SessionStore {
  const store = chat2Store(env);
  return store ? new UpstashSessionStore(store) : defaultSessionStore();
}
