/**
 * SessionState storage. The default is an in-memory store (one per server process, survives dev HMR via globalThis).
 * Keys are always the authenticated userId + the client's conversationId, so one user can never read another's state.
 * Optimistic concurrency: `put` succeeds only when the stored version equals `expectedV` (null = must not exist).
 *
 * No Upstash here on purpose: production keys (`sparko:v2:`) are off-limits for this package and the route is dev-only.
 */
import type { SessionState, SessionStore } from "./contracts";

const MAX_ENTRIES = 2_000;
const TTL_MS = 6 * 60 * 60 * 1000;

function key(userId: string, conversationId: string): string {
  return `${userId}\u0000${conversationId}`;
}

export class InMemorySessionStore implements SessionStore {
  private map = new Map<string, { state: SessionState; at: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async get(userId: string, conversationId: string): Promise<SessionState | null> {
    const k = key(userId, conversationId);
    const hit = this.map.get(k);
    if (!hit) return null;
    if (this.now() - hit.at > TTL_MS) {
      this.map.delete(k);
      return null;
    }
    return structuredClone(hit.state);
  }

  async put(userId: string, conversationId: string, state: SessionState, expectedV: number | null): Promise<"ok" | "conflict"> {
    const k = key(userId, conversationId);
    const current = await this.get(userId, conversationId);
    const currentV = current ? current.v : null;
    if (currentV !== expectedV) return "conflict";
    this.map.delete(k); // re-insert = most recent (Map keeps insertion order → cheap LRU)
    this.map.set(k, { state: structuredClone(state), at: this.now() });
    while (this.map.size > MAX_ENTRIES) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    return "ok";
  }

  async delete(userId: string, conversationId: string): Promise<void> {
    this.map.delete(key(userId, conversationId));
  }
}

const g = globalThis as unknown as { __sparkoV2SessionStore?: InMemorySessionStore };

/** Process-wide default store. */
export function defaultSessionStore(): InMemorySessionStore {
  g.__sparkoV2SessionStore ??= new InMemorySessionStore();
  return g.__sparkoV2SessionStore;
}
