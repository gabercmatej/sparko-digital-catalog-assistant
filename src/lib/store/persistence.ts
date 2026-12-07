/**
 * Versioned localStorage persistence. Pure functions (no React) so they can be unit-tested.
 * Only IDs, settings and conversation text are stored — never images or secrets.
 *
 * PER-USER KEYS (WP0). Each signed-in account gets its own key `sparko:v2:u:<scope>`. The scope is computed on the
 * server (src/lib/storageScope.ts): a truncated HMAC-SHA-256 of the account id under the server auth secret,
 * base64url. It is not reversible and contains no username, id or other PII. Nothing is ever written without a scope.
 *
 * LEGACY KEY. Before WP0 every account in a browser shared one key, `sparko:v2`. Its owner cannot be known, so it
 * is NEVER assigned to any user and NEVER deleted: on the first hydrate it is QUARANTINED, i.e. copied byte-for-byte
 * to `sparko:v2:legacy`. COPY ONLY: the shared key itself stays exactly as it was, so a rollback to the pre-WP0 build
 * (RELEASE-RUNBOOK §5) finds its data intact. Removing `sparko:v2` is deferred to a later release. If the copy fails
 * (quota, no storage) nothing changes. The app never reads either key into a user's state.
 */
import type { Conversation, SavedItem, SpPlusSetting } from "../types";

/** Pre-WP0 shared key (all accounts of a browser). Never read into a user's state. */
export const LEGACY_STORAGE_KEY = "sparko:v2";
/** Where the legacy payload is kept, untouched, after quarantine. */
export const LEGACY_QUARANTINE_KEY = "sparko:v2:legacy";
export const USER_KEY_PREFIX = "sparko:v2:u:";
/**
 * Cross-tab session marker: the opaque scope of the account this browser is signed in as, or "" after a logout.
 * Written on every hydrate / logout so OTHER tabs (still showing an earlier account) notice an account switch or a
 * logout through the "storage" event. It holds only the scope that already forms the user's key name — no PII.
 */
export const SESSION_SCOPE_KEY = "sparko:v2:session-scope";

/** Record which account (scope) is active in this browser; null / "" = signed out. Never throws. */
export function announceSession(storage: Storage | null | undefined, scope: string | null): void {
  if (!storage) return;
  try {
    const value = scope ?? "";
    if (storage.getItem(SESSION_SCOPE_KEY) !== value) storage.setItem(SESSION_SCOPE_KEY, value);
  } catch {
    /* storage unavailable: cross-tab sync degrades to the visibility / pageshow checks */
  }
}

/**
 * True when a tab holding `ownScope` must drop its state: another tab announced a different account or a logout ("").
 * A missing marker (null: never written or storage cleared) is not evidence of a switch.
 */
export function isForeignSession(ownScope: string | null, announced: string | null): boolean {
  if (!ownScope || announced === null) return false;
  return announced !== ownScope;
}
export const STORAGE_VERSION = 1;

const SCOPE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** The localStorage key of one account (scope from the server), or null for a missing / malformed scope. */
export function userStorageKey(scope: string | null | undefined): string | null {
  return typeof scope === "string" && SCOPE_RE.test(scope) ? USER_KEY_PREFIX + scope : null;
}

/**
 * Keep a verified copy of the shared pre-WP0 payload without touching it (see LEGACY KEY above).
 * "none": nothing to do; "quarantined": copy present and verified (shared key left in place); "kept": no copy made
 * (write failed, or an earlier, different copy exists), everything left as is.
 */
export function quarantineLegacy(storage: Storage | null | undefined): "none" | "quarantined" | "kept" {
  if (!storage) return "none";
  try {
    const raw = storage.getItem(LEGACY_STORAGE_KEY);
    if (raw === null) return "none";
    const existing = storage.getItem(LEGACY_QUARANTINE_KEY);
    // Never overwrite an earlier quarantine with different data: keep both untouched.
    if (existing !== null && existing !== raw) return "kept";
    if (existing === null) storage.setItem(LEGACY_QUARANTINE_KEY, raw);
    if (storage.getItem(LEGACY_QUARANTINE_KEY) !== raw) return "kept";
    // Copy only: the shared key is NOT removed, so a rollback to the pre-WP0 build still finds it (F-4).
    return "quarantined";
  } catch {
    return "kept";
  }
}

export type PersistedState = {
  v: typeof STORAGE_VERSION;
  saved: SavedItem[];
  /** User conversations only; demo conversations are static and never stored. */
  conversations: Conversation[];
  activeConversationId: string | null;
  settings: { spPlus: SpPlusSetting; leafletHintSeen: boolean };
};

export function emptyState(): PersistedState {
  return { v: STORAGE_VERSION, saved: [], conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: false } };
}

export type LoadResult = { state: PersistedState; status: "ok" | "empty" | "recovered" | "unavailable" };

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

const strings = (x: unknown): string[] | undefined => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : undefined);

/**
 * S7 R4 #8: one stored message, shape-checked field by field (V1 and the V2 markers `engine` / `catalogMode` / `archive`).
 * Unknown or malformed fields are dropped rather than trusted, so a hand-edited or stale localStorage entry cannot hand
 * the renderer a block or marker of the wrong shape. Content (offer ids etc.) is still checked where it is rendered.
 */
function sanitizeMessage(m: Record<string, unknown>): Conversation["messages"][number] {
  const status = m.status === "ok" || m.status === "error" ? m.status : m.status === "pending" ? "pending" : "ok";
  const out: Record<string, unknown> = {
    id: m.id,
    role: m.role,
    createdAt: typeof m.createdAt === "number" ? m.createdAt : 0,
    // A request that was in flight when the page closed cannot complete; mark it recoverable.
    text: status === "pending" ? (m.text as string) || "Odgovor je bil prekinjen." : m.text,
    status: status === "pending" ? "error" : status,
  };
  if (Array.isArray(m.blocks)) out.blocks = m.blocks.filter((b) => isObj(b) && typeof b.type === "string");
  if (m.mode === "live" || m.mode === "fallback" || m.mode === "deterministic") out.mode = m.mode;
  const ctx = strings(m.contextProductIds);
  if (ctx) out.contextProductIds = ctx;
  if (typeof m.retryOf === "string") out.retryOf = m.retryOf;
  if (Array.isArray(m.actions)) out.actions = m.actions.filter((a) => isObj(a) && typeof a.type === "string" && typeof a.productId === "string");
  if (typeof m.modeNotice === "string") out.modeNotice = m.modeNotice;
  if (m.engine === "v1" || m.engine === "v2") out.engine = m.engine;
  if (m.catalogMode === "archive") {
    out.catalogMode = "archive";
    const a = m.archive;
    if (isObj(a) && typeof a.validFrom === "string" && typeof a.validTo === "string") out.archive = { validFrom: a.validFrom, validTo: a.validTo };
  }
  return out as unknown as Conversation["messages"][number];
}

/** Sanitize an unknown parsed value into a valid PersistedState, dropping malformed entries. */
export function sanitize(input: unknown, knownProductIds?: Set<string>): PersistedState {
  const base = emptyState();
  if (!isObj(input)) return base;
  const seen = new Set<string>();
  const saved: SavedItem[] = [];
  if (Array.isArray(input.saved)) {
    for (const s of input.saved) {
      if (!isObj(s) || typeof s.productId !== "string" || typeof s.offerId !== "string") continue;
      if (knownProductIds && !knownProductIds.has(s.productId)) continue;
      if (seen.has(s.productId)) continue;
      seen.add(s.productId);
      saved.push({ productId: s.productId, offerId: s.offerId, savedAt: typeof s.savedAt === "number" ? s.savedAt : 0 });
    }
  }
  const conversations: Conversation[] = [];
  if (Array.isArray(input.conversations)) {
    for (const c of input.conversations) {
      if (!isObj(c) || typeof c.id !== "string" || !Array.isArray(c.messages)) continue;
      const messages = (c.messages as unknown[])
        .filter((m): m is Record<string, unknown> => isObj(m) && typeof m.id === "string" && (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
        .map(sanitizeMessage);
      conversations.push({
        id: c.id,
        kind: "user",
        title: typeof c.title === "string" ? c.title : "Pogovor",
        createdAt: typeof c.createdAt === "number" ? c.createdAt : 0,
        updatedAt: typeof c.updatedAt === "number" ? c.updatedAt : 0,
        messages,
        ...(typeof c.forkedFrom === "string" ? { forkedFrom: c.forkedFrom } : {}),
      });
    }
  }
  const settings = isObj(input.settings) ? input.settings : {};
  const spPlus = settings.spPlus === "yes" || settings.spPlus === "no" ? settings.spPlus : "unset";
  return {
    v: STORAGE_VERSION,
    saved,
    conversations,
    activeConversationId: typeof input.activeConversationId === "string" ? input.activeConversationId : null,
    settings: { spPlus, leafletHintSeen: settings.leafletHintSeen === true },
  };
}

/** Migrate older payloads. v1 is the first version; unknown versions are sanitized best-effort. */
export function migrate(input: unknown, knownProductIds?: Set<string>): PersistedState {
  return sanitize(input, knownProductIds);
}

export function load(storage: Storage | null | undefined, key: string, knownProductIds?: Set<string>): LoadResult {
  if (!storage) return { state: emptyState(), status: "unavailable" };
  let rawText: string | null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return { state: emptyState(), status: "unavailable" };
  }
  if (!rawText) return { state: emptyState(), status: "empty" };
  try {
    const parsed = JSON.parse(rawText);
    return { state: migrate(parsed, knownProductIds), status: "ok" };
  } catch {
    // Corrupt payload: keep a backup copy for debugging, start clean.
    try {
      storage.setItem(`${key}:corrupt`, rawText.slice(0, 200_000));
    } catch {
      /* ignore */
    }
    return { state: emptyState(), status: "recovered" };
  }
}

export function save(storage: Storage | null | undefined, key: string, state: PersistedState): "ok" | "unavailable" | "quota" {
  if (!storage) return "unavailable";
  try {
    storage.setItem(key, JSON.stringify(state));
    return "ok";
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED" ? "quota" : "unavailable";
  }
}
