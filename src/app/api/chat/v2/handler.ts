/**
 * C5 — POST /api/chat/v2. Kept outside route.ts so tests can inject the gates and the engine
 * (a route file may only export Next's route fields).
 *
 * Gate order: mode (404 when CHAT_V2_MODE resolves to "off") → session (401) → per-account eligibility
 * (resolveChatEngine; 404 when the account is not eligible) → burst per account (429) → 32 KB body (413) → daily live quota
 * (per user + global; over quota: deterministic fallback, no model call) → SSE stream of browser events (an explicit
 * per-type field allowlist in browserEvents.ts: no `done.usage`, no `tool` events).
 * The eligibility check runs on every request from the server-side session only; no query, header or body field
 * can grant access. Errors never expose internals; logs contain categories and usage only.
 */
import { createHash } from "node:crypto";
import type { SpPlusSetting } from "@/lib/types";
import { resolveChatEngine, type V2AccessAccount } from "@/lib/assistant/v2/access";
import { isV2Enabled } from "@/lib/assistant/v2/config";
import type { ChatEngine, EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine, type V2EngineOptions } from "@/lib/assistant/v2/engine";
import { toBrowserSse, toolLogEntry } from "./browserEvents";
import { serverNow } from "@/lib/clock";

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
  /** Burst check for one key (F-7: the V2 key is per account, see burstKey). */
  burst: (key: string) => { allowed: true } | { allowed: false; retryAfterSec: number };
  /** Daily live-turn caps for this account (default: checkV2Quota — per user + global, fail closed). */
  liveQuota: (userId: string) => Promise<{ allowed: boolean }>;
  engine: (opts: Pick<V2EngineOptions, "client" | "offlineReason">) => ChatEngine;
};

export type V2Account = V2AccessAccount & { id: string };

/**
 * F-7: the V2 burst bucket is keyed on the signed-in account (auth has passed), not on the first x-forwarded-for value,
 * so neither a rotated/forged header nor a shared NAT address moves a user to another bucket. The account id is hashed
 * and namespaced ("v2a:"), so it never collides with the V1 per-IP buckets of the shared limiter.
 */
export function burstKey(accountId: string): string {
  return "v2a:" + createHash("sha256").update(`sparko-v2-burst:${accountId}`).digest("hex").slice(0, 32);
}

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
    for (const h of b.history.slice(-MAX_HISTORY)) {
      const m = h as { role?: unknown; text?: unknown };
      if ((m.role !== "user" && m.role !== "assistant") || typeof m.text !== "string") return null;
      history.push({ role: m.role, text: m.text.slice(0, MAX_HISTORY_TEXT) });
    }
  }
  const saved = Array.isArray(b.savedProductIds) ? b.savedProductIds.filter((x): x is string => typeof x === "string" && ID.test(x)).slice(0, 200) : [];
  const sp = b.spPlus as SpPlusSetting | boolean | undefined;
  return { conversationId: b.conversationId, turnId: b.turnId, text, history, savedProductIds: saved, spPlus: sp === true || sp === "yes" ? true : sp === false || sp === "no" ? false : null };
}

export async function handleV2(request: Request, deps: V2Deps): Promise<Response> {
  const env = deps.env ?? process.env;
  if (!isV2Enabled(env)) return notFound();

  const unauthorized = await deps.rejectUnauthenticated();
  if (unauthorized) return unauthorized;

  const account = await deps.account();
  if (!account?.id) return json(401, "Za dostop se prijavite.", "unauthorized");
  if (resolveChatEngine(account, env) !== "v2") return notFound();

  const burst = deps.burst(burstKey(account.id));
  if (!burst.allowed) {
    return json(429, "Prejel sem preveč vprašanj naenkrat. Počakaj nekaj sekund in poskusi znova.", "rate_limited", { "Retry-After": String(burst.retryAfterSec) });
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
  const quota = await deps.liveQuota(userId).catch(() => ({ allowed: false }));
  const engine = deps.engine(quota.allowed ? {} : { client: null, offlineReason: "quota" });
  // S7 clock (CONTRACTS §1): the turn's "today" is the server day (SPARKO_TEST_NOW outside production), the same one
  // the shell hands to the UI, so cards and prose never disagree about validity.
  const input = { userId, ...body, now: serverNow() };

  const encoder = new TextEncoder();
  const iterator = engine.run(input)[Symbol.asyncIterator]();
  // Tool names and timings stay server-side: one log line per turn, never in the browser stream.
  const tools: string[] = [];
  const flushToolLog = () => {
    if (tools.length) console.info(`[chat-v2] turn=${body.turnId} tool_events=${tools.join(",")}`);
    tools.length = 0;
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Skip events the browser does not get (tool, unknown) so each pull enqueues at most one frame.
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) {
            flushToolLog();
            controller.close();
            return;
          }
          const tool = toolLogEntry(value);
          if (tool) tools.push(tool);
          const frame = toBrowserSse(value);
          if (frame) {
            controller.enqueue(encoder.encode(frame));
            return;
          }
        }
      } catch (err) {
        flushToolLog();
        console.error(`[chat-v2] server_error: ${err instanceof Error ? err.name : "unknown"}`);
        const e: EngineEvent = { type: "error", code: "server_error", message: "Sparko trenutno ne more odgovoriti. Poskusi znova čez trenutek." };
        controller.enqueue(encoder.encode(toBrowserSse(e)));
        controller.close();
      }
    },
    async cancel() {
      await iterator.return?.(undefined);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" },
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
  return {
    rejectUnauthenticated,
    account: async () => {
      const a = (await getSession())?.account;
      return a ? { id: a.id, username: a.username, role: a.role } : null;
    },
    burst: (h) => rl.burstLimiter.check(h),
    liveQuota: (userId) => quota.checkV2Quota(userId, { env: process.env }),
    engine: (opts) => createV2Engine({ ...opts, sessionStore }),
  };
}
