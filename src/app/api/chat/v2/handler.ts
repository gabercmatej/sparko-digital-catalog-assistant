/**
 * C5 — POST /api/chat/v2. Kept outside route.ts so tests can inject the gates and the engine
 * (a route file may only export Next's route fields).
 *
 * Gate order: mode (404 when CHAT_V2_MODE resolves to "off") → same origin (403, CSRF) → session (401) → per-account eligibility
 * (resolveChatEngine; 404 when the account is not eligible) → burst per account (429) → 32 KB body (413) → daily live quota
 * (per user + global; over quota: deterministic fallback, no model call) → SSE stream of browser events (an explicit
 * per-type field allowlist in browserEvents.ts: no `done.usage`, no `tool` events).
 * The eligibility check runs on every request from the server-side session only; no query, header or body field
 * can grant access. Errors never expose internals; logs contain categories and usage only.
 */
import type { SpPlusSetting } from "@/lib/types";
import { resolveChatEngine, type V2AccessAccount } from "@/lib/assistant/v2/access";
import { isV2Enabled } from "@/lib/assistant/v2/config";
import type { ChatEngine, CorePersonalHints, EngineEvent } from "@/lib/assistant/v2/contracts";
import type { V2EngineOptions } from "@/lib/assistant/v2/engine";
import { chatPipeline, createChatEngine } from "@/lib/assistant/v2/pipeline";
import { toBrowserSse, toolLogEntry } from "./browserEvents";
import { serverNow } from "@/lib/clock";
import { accountBurstKey, LOCK_UNAVAILABLE, type TurnLock } from "@/lib/assistant/ratelimit";
import { requireSameOrigin } from "@/lib/auth/origin";
import { after } from "next/server";

export const MAX_BODY_BYTES = 32 * 1024;
const MAX_TEXT = 1000;
const MAX_HISTORY = 24;
const MAX_HISTORY_TEXT = 4000;
const NO_STORE = { "Cache-Control": "no-store" };
const ID = /^[A-Za-z0-9_-]{1,80}$/;

export type V2Deps = {
  env?: Record<string, string | undefined>;
  /** 401 response or null (default: rejectUnauthenticated). */
  rejectUnauthenticated: () => Promise<Response | null>;
  /** The signed-in account from the server-side session (default: getSession().account). */
  account: () => Promise<V2Account | null>;
  /** Burst check for one key (F-7: the V2 key is per account, see burstKey; S7: durable, shared with V1). */
  burst: (key: string) => BurstDecision | Promise<BurstDecision>;
  /** Daily live-turn caps for this account (default: checkV2Quota — per user + global, fail closed). */
  liveQuota: (userId: string) => Promise<{ allowed: boolean }>;
  engine: (opts: Pick<V2EngineOptions, "client" | "offlineReason">) => ChatEngine;
  /** One running turn per account (S7 R4 #8; default: accountTurnLock). Omitted in unit tests = no lock. */
  turnLock?: TurnLock;
  /**
   * C4 personalization (Lead 3, src/lib/personalization). Omitted = off (the default on this branch; wired at
   * integration). Implementations return null / do nothing unless the build flag is on and the user opted in. Only the
   * account id, the turn id and catalog product ids cross this boundary, never message text.
   */
  personalization?: V2Personalization;
  /** Runs work after the response has finished (default: `after` from next/server). Needed only with personalization. */
  afterResponse?: (task: () => Promise<void>) => void;
};

export type V2Personalization = {
  /** Saved preferences for the core prompt (getChatPersonalizationContext). */
  chatHints: (accountId: string) => Promise<CorePersonalHints | null>;
  /** One learning signal per resolved live turn (recordShoppingEvent, type chat_request, idempotent by eventId). */
  recordChatRequest: (accountId: string, eventId: string, productIds: string[]) => Promise<unknown>;
};

/** Product ids recorded per chat turn (Lead 3's chat_request schema accepts at most 6). */
const MAX_RECORDED_IDS = 6;

export type V2Account = V2AccessAccount & { id: string };
type BurstDecision = { allowed: boolean; retryAfterSec?: number };

/** SSE comment sent while the engine is busy (tool calls, a slow model): keeps proxies from closing an idle stream. */
export const HEARTBEAT_FRAME = ": keep-alive\n\n";
export const HEARTBEAT_MS = 10_000;

/**
 * F-7: the V2 burst bucket is keyed on the signed-in account (auth has passed), not on the first x-forwarded-for value,
 * so neither a rotated/forged header nor a shared NAT address moves a user to another bucket. The account id is hashed
 * and namespaced ("v2a:"), so it never collides with the V1 per-IP buckets of the shared limiter.
 */
export function burstKey(accountId: string): string {
  return accountBurstKey(accountId);
}

/** Response header set on an accepted core-pipeline stream (review H1). */
export const PIPELINE_HEADER = "X-Sparko-Pipeline";

const notFound = () => new Response("Not Found", { status: 404, headers: NO_STORE });

type Body = {
  conversationId: string;
  turnId: string;
  text: string;
  history: { role: "user" | "assistant"; text: string }[];
  savedProductIds: string[];
  /** SPAR plus card: true = has it, false = does not, null = not selected (unknown). */
  spPlus: boolean | null;
};

function json(status: number, error: string, code: string, extra: Record<string, string> = {}): Response {
  return Response.json({ error, code }, { status, headers: { ...NO_STORE, ...extra } });
}

/** Strict body parsing. `uiEvent` (a tapped choice / button) is accepted and its label used when text is empty. */
export function parseBody(raw: unknown): Body | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.conversationId !== "string" || !ID.test(b.conversationId)) return null;
  if (typeof b.turnId !== "string" || !ID.test(b.turnId)) return null;
  let text = typeof b.text === "string" ? b.text : "";
  const ui = b.uiEvent as { label?: unknown } | undefined;
  if (!text.trim() && ui && typeof ui === "object" && typeof ui.label === "string") text = ui.label;
  text = text.trim();
  if (!text || text.length > MAX_TEXT) return null;
  const history: Body["history"] = [];
  if (b.history !== undefined) {
    if (!Array.isArray(b.history)) return null;
    // Review L6: every entry is validated, not only the kept tail, so a malformed entry anywhere rejects the request
    // (400) instead of being silently dropped by the slice. The body is capped at MAX_BODY_BYTES, so this stays cheap;
    // a long but well-formed history is still accepted and only its last MAX_HISTORY entries are used.
    for (const h of b.history as unknown[]) {
      if (!h || typeof h !== "object") return null;
      const m = h as { role?: unknown; text?: unknown };
      if ((m.role !== "user" && m.role !== "assistant") || typeof m.text !== "string") return null;
      history.push({ role: m.role, text: m.text.slice(0, MAX_HISTORY_TEXT) });
    }
    history.splice(0, Math.max(0, history.length - MAX_HISTORY));
  }
  const saved = Array.isArray(b.savedProductIds) ? b.savedProductIds.filter((x): x is string => typeof x === "string" && ID.test(x)).slice(0, 200) : [];
  const sp = b.spPlus as SpPlusSetting | boolean | undefined;
  return { conversationId: b.conversationId, turnId: b.turnId, text, history, savedProductIds: saved, spPlus: sp === true || sp === "yes" ? true : sp === false || sp === "no" ? false : null };
}

export async function handleV2(request: Request, deps: V2Deps, opts: { heartbeatMs?: number } = {}): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!isV2Enabled(env)) return notFound();

  const crossSite = requireSameOrigin(request);
  if (crossSite) return crossSite;

  const unauthorized = await deps.rejectUnauthenticated();
  if (unauthorized) return unauthorized;

  const account = await deps.account();
  if (!account?.id) return json(401, "Za dostop se prijavite.", "unauthorized");
  if (resolveChatEngine(account, env) !== "v2") return notFound();

  const burst = await deps.burst(burstKey(account.id));
  if (!burst.allowed) {
    return json(429, "Prejel sem preveč vprašanj naenkrat. Počakaj nekaj sekund in poskusi znova.", "rate_limited", { "Retry-After": String(burst.retryAfterSec ?? 1) });
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return json(413, "Sporočilo je predolgo.", "bad_request");
  let body: Body | null;
  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return json(413, "Sporočilo je predolgo.", "bad_request");
    body = parseBody(JSON.parse(raw));
  } catch {
    body = null;
  }
  if (!body) return json(400, "Sporočila nisem razumel. Poskusi znova.", "bad_request");

  const userId = account.id;
  // R4 #8: a second turn while one is still streaming (another tab, a double submit) is refused before it can touch
  // the quota or the model. The lock is given back when the stream ends, errors or is cancelled.
  const lockKey = burstKey(account.id);
  // M4: the lock is held with an owner token; only this turn's token can give it back.
  const lockToken = deps.turnLock ? await deps.turnLock.acquire(lockKey) : null;
  if (lockToken === LOCK_UNAVAILABLE) {
    return json(503, "Sparko trenutno ne more odgovoriti. Poskusi znova čez trenutek.", "unavailable", { "Retry-After": "5" });
  }
  if (deps.turnLock && !lockToken) {
    return json(409, "Sparko še odgovarja na prejšnje vprašanje. Počakaj na odgovor in poskusi znova.", "turn_in_progress");
  }
  let unlocked = false;
  const unlock = () => {
    if (unlocked || !deps.turnLock || !lockToken) return;
    unlocked = true;
    void deps.turnLock.release(lockKey, lockToken).catch(() => undefined);
  };
  // H1: on a stop the lock is given back only once the engine's generator has actually settled, so no second turn can
  // start while the first one could still call the model or commit. Both pipelines get the turn's abort signal (S9 A2-02:
  // the legacy engine links it into its model calls only; its input is otherwise unchanged).
  const core = chatPipeline(env) === "core";
  const turnAbort = new AbortController();

  let iterator: AsyncIterator<EngineEvent>;
  try {
    const quota = await deps.liveQuota(userId).catch(() => ({ allowed: false }));
    const engine = deps.engine(quota.allowed ? {} : { client: null, offlineReason: "quota" });
    // S7 clock (CONTRACTS §1): the turn's "today" is the server day (SPARKO_TEST_NOW outside production), the same one
    // the shell hands to the UI, so cards and prose never disagree about validity.
    // C4: preferences reach the core prompt only (the legacy engine's input stays as it was, plus the abort signal). A failing or slow
    // store never blocks the turn: no hints.
    const personalHints = core && deps.personalization ? await deps.personalization.chatHints(userId).catch(() => null) : null;
    const input = core
      ? { userId, ...body, now: serverNow(), signal: turnAbort.signal, ...(personalHints ? { personalHints } : {}) }
      : { userId, ...body, now: serverNow(), signal: turnAbort.signal };
    iterator = engine.run(input)[Symbol.asyncIterator]();
  } catch (err) {
    unlock();
    throw err;
  }

  // C4: product ids of the turn's live answer, recorded after the response as one chat_request signal (no text).
  let resolvedIds: string[] = [];
  const personalization = deps.personalization;
  if (personalization) {
    const schedule = deps.afterResponse ?? after;
    schedule(async () => {
      if (!resolvedIds.length) return;
      await personalization.recordChatRequest(userId, `chat:${body.turnId}`, resolvedIds.slice(0, MAX_RECORDED_IDS)).catch(() => undefined);
    });
  }

  const encoder = new TextEncoder();
  // Tool names and timings stay server-side: one log line per turn, never in the browser stream.
  const tools: string[] = [];
  const flushToolLog = () => {
    if (tools.length) console.info(`[chat-v2] turn=${body.turnId} tool_events=${tools.join(",")}`);
    tools.length = 0;
  };
  // R4 #4: the turn stops when the browser goes away. Abort (request.signal) and stream cancel both end the engine's
  // generator: the step in flight finishes, no further step (tool call, model call) starts.
  // The engine step in flight; kept across pulls when a heartbeat is sent instead of waiting longer.
  let pending: Promise<IteratorResult<EngineEvent>> | null = null;
  let stopped = false;
  // Set once the engine's generator has finished (done, threw, or returned after a stop).
  let settled = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    flushToolLog();
    // Core: the whole turn stops. Legacy (S9 A2-02): the model call in flight is cancelled, no further one starts.
    turnAbort.abort();
    if (settled) return unlock();
    // The step in flight ends (core: sees the abort; legacy: its model call is cancelled, any other work runs to its
    // end); return() then finishes the generator.
    // Only then is the lock free (R6-08: the legacy branch used to unlock first).
    const inFlight: Promise<unknown> = pending ?? Promise.resolve();
    void inFlight
      .catch(() => undefined)
      .then(() => iterator.return?.(undefined))
      .catch(() => undefined)
      .finally(() => {
        settled = true;
        unlock();
      });
  };
  request.signal?.addEventListener("abort", stop, { once: true });
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const HEARTBEAT = Symbol("heartbeat");
  const nextOrHeartbeat = async (): Promise<IteratorResult<EngineEvent> | typeof HEARTBEAT> => {
    pending ??= iterator.next();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const beat = new Promise<typeof HEARTBEAT>((resolve) => {
      timer = setTimeout(() => resolve(HEARTBEAT), heartbeatMs);
    });
    try {
      const r = await Promise.race([pending, beat]);
      if (r !== HEARTBEAT) pending = null;
      return r;
    } finally {
      clearTimeout(timer);
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      // After a cancel the controller is closed; an in-flight pull must then end quietly.
      const close = () => {
        // After a stop, stop() gives the lock back once the generator settled.
        if (!stopped || settled) unlock();
        try {
          controller.close();
        } catch {
          /* already closed (cancelled) */
        }
      };
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          /* already closed (cancelled) */
        }
      };
      if (stopped) return close();
      try {
        // Skip events the browser does not get (tool, unknown) so each pull enqueues at most one frame.
        for (;;) {
          const r = await nextOrHeartbeat();
          if (stopped) return close();
          if (r === HEARTBEAT) return send(HEARTBEAT_FRAME);
          const { value, done } = r;
          if (done) {
            settled = true;
            flushToolLog();
            return close();
          }
          if (value.type === "done" && value.mode === "live") resolvedIds = value.contextProductIds;
          const tool = toolLogEntry(value);
          if (tool) tools.push(tool);
          const frame = toBrowserSse(value);
          if (frame) return send(frame);
        }
      } catch (err) {
        settled = true;
        flushToolLog();
        if (stopped) return close();
        console.error(`[chat-v2] server_error: ${err instanceof Error ? err.name : "unknown"}`);
        const e: EngineEvent = { type: "error", code: "server_error", message: "Sparko trenutno ne more odgovoriti. Poskusi znova čez trenutek." };
        send(toBrowserSse(e));
        close();
      }
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      // H1: the client keeps an accepted core turn on V2 (it may already have changed the list); legacy turns keep the
      // old V1 fallback. The header names the pipeline only, nothing about the account.
      ...(core ? { [PIPELINE_HEADER]: "core" } : {}),
    },
  });
}

/**
 * GET engine probe, same rule as POST: 404 when CHAT_V2_MODE is off, the auth response when signed out, otherwise
 * `{ engine: "v2" | "v1", enabled }` for the signed-in account. The client uses V2 only on `engine: "v2"`.
 */
export async function probeV2(deps: Pick<V2Deps, "env" | "rejectUnauthenticated" | "account">): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!isV2Enabled(env)) return notFound();
  const unauthorized = await deps.rejectUnauthenticated();
  if (unauthorized) return unauthorized;
  const account = await deps.account();
  if (!account?.id) return json(401, "Za dostop se prijavite.", "unauthorized");
  const engine = resolveChatEngine(account, env);
  return Response.json({ engine, enabled: engine === "v2" }, { headers: NO_STORE });
}

/** Production wiring (lazy imports keep the auth/ratelimit modules out of unit tests that inject deps). */
export async function defaultDeps(): Promise<V2Deps> {
  const [{ rejectUnauthenticated, getSession }, rl, quota, stores] = await Promise.all([
    import("@/lib/auth/server"),
    import("@/lib/assistant/ratelimit"),
    import("@/lib/assistant/v2/sessionStoreQuota"),
    import("@/lib/assistant/v2/sessionStoreUpstash"),
  ]);
  const sessionStore = stores.selectSessionStore(process.env);
  // C4 (integration): only with NEXT_PUBLIC_SPARKO_PERSONALIZATION on is the dependency provided at all, so with the
  // flag off the handler runs exactly as before (no store read, nothing scheduled after the response). With it on,
  // Lead 3's functions still return null / write nothing unless the user opted in. Only ids cross: never message text.
  const { isPersonalizationAvailable } = await import("@/lib/personalization/flag");
  const personalization: V2Personalization | undefined = isPersonalizationAvailable()
    ? await import("@/lib/personalization").then((pers) => ({
        chatHints: (id: string) => pers.getChatPersonalizationContext({ id }),
        recordChatRequest: (id: string, eventId: string, productIds: string[]) =>
          pers.recordShoppingEvent({ id }, { type: "chat_request", eventId, productIds }),
      }))
    : undefined;
  return {
    ...(personalization ? { personalization } : {}),
    rejectUnauthenticated,
    account: async () => {
      const a = (await getSession())?.account;
      return a ? { id: a.id, username: a.username, role: a.role } : null;
    },
    burst: (h) => rl.accountBurstLimiter.check(h),
    liveQuota: (userId) => quota.checkV2Quota(userId, { env: process.env }),
    // S7: CHAT_V2_PIPELINE=core selects the core pipeline; unset / anything else is the frozen legacy engine.
    engine: (opts) => createChatEngine({ ...opts, sessionStore }, process.env),
    turnLock: rl.accountTurnLock,
  };
}
