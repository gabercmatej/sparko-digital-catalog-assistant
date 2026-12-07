"use client";
/**
 * Chat V2 client switch (no visual change). The SERVER decides the engine: GET /api/chat/v2 answers
 * `{ engine: "v2" | "v1" }` for the signed-in account (CHAT_V2_MODE, see src/lib/assistant/v2/access.ts), or 404 when
 * V2 is off. V2 is used only on `engine === "v2"`; anything else (404, 401, network, malformed) means V1. Nothing the
 * browser stores or sends can select V2: the POST re-checks the same rule and answers 404 to an ineligible account.
 *
 * V1 (src/lib/chat/useChat.ts and /api/chat) is untouched. When V2 fails BEFORE its first text token (404/5xx,
 * network, idle timeout, a pre-token server error) the turn is re-run on V1 /api/chat into the same placeholder.
 * Rate-limit / bad-request answers are shown as-is (re-running them on V1 would double the user's allowance).
 *
 * Messages are written through the same store functions as V1, so rendering, history and persistence are identical.
 * The V2 answer streams: the placeholder stays "pending" (typing dots) until the first validated sentence arrives.
 */
import { useEffect, useSyncExternalStore } from "react";
import { getDemoConversation, isDemoId } from "@/lib/demo-conversations";
import {
  buildRequest,
  failureText,
  goToLogin,
  isChatResponse,
  MAX_INPUT_CHARS,
  REQUEST_TIMEOUT_MS,
  removeResultLine,
  sanitizeActions,
  sanitizeBlocks,
  saveResultLine,
  statusToFailure,
  type ChatFailure,
} from "@/lib/chat/messages";
import { getOffer } from "@/lib/catalog";
import { anyRequestInFlight, isRequestInFlight, retryMessage, sendFromHome, sendMessage } from "@/lib/chat/useChat";
import { appendMessage, createConversation, forkConversation, getConversation, getState, isSaved, newId, removeProduct, saveProduct, updateMessage } from "@/lib/store/store";
import type { ChatAction, Message, MessageBlock } from "@/lib/types";

/**
 * F-9: products this turn actually showed or discussed: the products of its displayed blocks plus its context ids.
 * A save directive is applied only for one of these; anything else gets the existing "not added" line.
 */
export function turnProductIds(blocks: MessageBlock[], contextProductIds: unknown): Set<string> {
  const ids = new Set<string>();
  const addOffer = (offerId: unknown) => {
    const pid = typeof offerId === "string" ? getOffer(offerId)?.productId : undefined;
    if (pid) ids.add(pid);
  };
  for (const b of blocks) {
    if (b.type === "products") b.offerIds.forEach(addOffer);
    else if (b.type === "discount_timeline") b.currentOfferIds.forEach(addOffer);
  }
  if (Array.isArray(contextProductIds)) for (const x of contextProductIds) if (typeof x === "string") ids.add(x);
  return ids;
}

/**
 * Apply the save / remove directives of one finished turn (F-9). Save: only a product of this turn (turnProductIds).
 * Remove: only a product that is actually saved. Returns the result lines appended to the answer (unchanged wording).
 */
export function applyStoreActions(acts: ChatAction[], turnIds: Set<string>): string[] {
  const lines: string[] = [];
  for (const a of acts) {
    if (a.type === "save") lines.push(saveResultLine(a.productId, turnIds.has(a.productId) ? saveProduct(a.productId) : "unknown"));
    else if (a.type === "remove") lines.push(removeResultLine(a.productId, isSaved(a.productId) && removeProduct(a.productId)));
  }
  return lines;
}

/** No event for this long → the turn is treated as timed out (the server's own budget is shorter). */
const IDLE_TIMEOUT_MS = 30_000;

/**
 * Review H1: a core-pipeline turn the server accepted (200 + `X-Sparko-Pipeline: core`) is never re-run on V1 — the
 * core turn may already have changed the list. The server ends every core turn by itself within its 50 s deadline, so
 * for core any received bytes (keep-alive comments included) re-arm the idle timer; a broken stream is reported with a
 * retry that reuses the same turn id (list operations of a turn id replay idempotently).
 */
const PIPELINE_HEADER = "X-Sparko-Pipeline";
export const CORE_INTERRUPTED_TEXT = "Odgovor se je prekinil, preden je bil končan. Poskusi znova.";

// ---------------------------------------------------------------- engine probe

export type ProbeAnswer = { engine: "v2" | "v1" };

/** Interpret the probe response: V2 only for a 200 JSON `{ engine: "v2" }`. */
export async function readProbe(res: Pick<Response, "ok" | "json"> & Partial<Pick<Response, "text">>): Promise<boolean> {
  if (!res.ok) {
    // Drain the body (404 when CHAT_V2_MODE=off, 401 when signed out): an unread body keeps the request open in the
    // browser, which holds the connection and never lets the page reach network idle.
    await res.text?.().catch(() => "");
    return false;
  }
  try {
    const body = (await res.json()) as Partial<ProbeAnswer> | null;
    return !!body && body.engine === "v2";
  } catch {
    return false;
  }
}

/**
 * The engine for this page load: "pending" until the probe answers, then cached. Sign-in, sign-out and account
 * changes are full page loads (LoginView / AppShell / Sidebar use window.location.replace), so the cache never
 * outlives the account it was asked for. A server mode change is still enforced per request: the POST re-checks
 * eligibility and an ineligible account gets 404, which hands the turn to V1.
 */
export type ChatEngineState = "pending" | "v1" | "v2";

/** How long a send made before the probe answered waits for it; then the turn runs on V1 (the safe default). */
export const ENGINE_PROBE_WAIT_MS = 1500;

let engineState: ChatEngineState = "pending";
let probing: Promise<"v1" | "v2"> | null = null;
const engineListeners = new Set<() => void>();

function setEngineState(next: ChatEngineState) {
  if (engineState === next) return;
  engineState = next;
  for (const l of engineListeners) l();
}

/**
 * A probe answer that settles the engine for this page load: 200 (engine v2 or not), 404 (V2 off / not eligible),
 * 401 / 403 (signed out). Anything else (429, 5xx, a proxy page) is transient: that turn runs on V1, nothing is cached.
 */
export function isFinalProbeStatus(status: number): boolean {
  return status === 200 || status === 401 || status === 403 || status === 404;
}

/**
 * Starts the probe once per page load (concurrent callers share it). A network error or a transient status (429, 5xx)
 * leaves "pending" so the next call retries: one bad moment must not pin a reviewer to V1 until the page reloads.
 */
function startEngineProbe(): Promise<"v1" | "v2"> {
  if (engineState !== "pending") return Promise.resolve(engineState);
  probing ??= fetch("/api/chat/v2", { method: "GET", cache: "no-store", credentials: "same-origin" })
    .then(async (res) => {
      const ok = await readProbe(res);
      if (!ok && !isFinalProbeStatus(res.status)) {
        probing = null;
        return "v1" as const;
      }
      const engine = ok ? "v2" : "v1";
      setEngineState(engine);
      return engine;
    })
    .catch(() => {
      probing = null;
      return "v1" as const;
    });
  return probing;
}

/** The engine for a turn: the cached answer, else the probe's answer within `timeoutMs`, else V1 (not cached). */
export function resolveEngine(timeoutMs = ENGINE_PROBE_WAIT_MS): Promise<"v1" | "v2"> {
  if (engineState !== "pending") return Promise.resolve(engineState);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("v1"), timeoutMs);
    void startEngineProbe().then((engine) => {
      clearTimeout(timer);
      resolve(engine);
    });
  });
}

export function getChatEngine(): ChatEngineState {
  return engineState;
}

function subscribeEngine(listener: () => void): () => void {
  engineListeners.add(listener);
  return () => {
    engineListeners.delete(listener);
  };
}

/** The engine state ("pending" during SSR and the first render); mounting starts the probe if it has not run yet. */
export function useChatEngine(): ChatEngineState {
  const state = useSyncExternalStore(subscribeEngine, getChatEngine, () => "pending" as const);
  useEffect(() => {
    void startEngineProbe();
  }, []);
  return state;
}

/** True when the server says this account uses Chat V2 (false during SSR, before the probe answers and on any doubt). */
export function useChatV2Enabled(): boolean {
  return useChatEngine() === "v2";
}

/** Test hook: forget the cached engine and any in-flight probe. */
export function __resetChatEngineForTests() {
  engineState = "pending";
  probing = null;
  engineListeners.clear();
}

// ---------------------------------------------------------------- archive marker

/**
 * Stored on an assistant message when the V2 `done` event says the answer comes from expired (archived) catalogs.
 * Kept as an extra optional field on the persisted message (no shared type change); read with archiveMarkerOf.
 */
export type ArchiveMarker = { catalogMode: "archive"; archive?: { validFrom: string; validTo: string } };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function archiveMarkerOf(message: Message): ArchiveMarker | null {
  const m = message as Message & { catalogMode?: unknown; archive?: unknown };
  if (m.catalogMode !== "archive") return null;
  const a = m.archive as { validFrom?: unknown; validTo?: unknown } | undefined;
  const ok = !!a && typeof a.validFrom === "string" && typeof a.validTo === "string" && ISO_DAY.test(a.validFrom) && ISO_DAY.test(a.validTo);
  return { catalogMode: "archive", archive: ok ? { validFrom: a.validFrom as string, validTo: a.validTo as string } : undefined };
}

/** The message patch for a `done` event: the marker when archived, otherwise explicitly cleared (retries). */
function markerPatch(e: { catalogMode?: unknown; archive?: unknown }): { catalogMode?: "archive"; archive?: ArchiveMarker["archive"] } {
  const marker = e.catalogMode === "archive" ? archiveMarkerOf({ catalogMode: "archive", archive: e.archive } as unknown as Message) : null;
  return marker ? { catalogMode: "archive", archive: marker.archive } : { catalogMode: undefined, archive: undefined };
}

/** The engine that wrote an assistant message ("v1" | "v2"), when chatV2.ts wrote it; otherwise undefined. */
export function engineMarkerOf(message: Message): "v1" | "v2" | undefined {
  const e = (message as Message & { engine?: unknown }).engine;
  return e === "v1" || e === "v2" ? e : undefined;
}

// ---------------------------------------------------------------- SSE

type V2Event =
  | { type: "status"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "block"; block: MessageBlock }
  | { type: "action"; action: ChatAction }
  | {
      type: "done";
      mode: "live" | "fallback";
      notice?: string;
      contextProductIds: string[];
      catalogMode?: "current" | "archive";
      archive?: { validFrom: string; validTo: string; catalogIds?: string[] };
    }
  | { type: "error"; code: string; message: string };

/** Same framing as src/lib/assistant/v2/stream.ts (kept local so the server modules stay out of the client bundle). */
export function parseSseFrames(chunk: string): { events: V2Event[]; rest: string } {
  const events: V2Event[] = [];
  const frames = chunk.split("\n\n");
  const rest = frames.pop() ?? "";
  for (const frame of frames) {
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      events.push(JSON.parse(data) as V2Event);
    } catch {
      // ignore malformed frames
    }
  }
  return { events, rest };
}

// ---------------------------------------------------------------- send

const inFlight = new Map<string, AbortController>();
const inFlightListeners = new Set<() => void>();

function setInFlight(conversationId: string, controller: AbortController | null) {
  if (controller) inFlight.set(conversationId, controller);
  else inFlight.delete(conversationId);
  for (const l of inFlightListeners) l();
}

function subscribeInFlight(listener: () => void): () => void {
  inFlightListeners.add(listener);
  return () => {
    inFlightListeners.delete(listener);
  };
}

/**
 * True while a V2 answer for this conversation is still streaming. The placeholder switches to "ok" on the first
 * sentence (so the typing dots end), but the composer/chips must stay busy until the stream is done.
 */
export function useChatV2Streaming(conversationId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeInFlight,
    () => (conversationId ? inFlight.has(conversationId) : false),
    () => false,
  );
}

/**
 * Pre-token V2 failures that hand the turn to V1. Rate limits, bad requests (incl. 409 turn_in_progress) and an expired
 * session are the user's answer, not a V2 fault.
 */
function fallsBackToV1(kind: ChatFailure): boolean {
  return kind !== "rate_limited" && kind !== "bad_request" && kind !== "unauthorized";
}

/** True while any turn of this tab (V1 or V2) runs: a Home send then waits instead of starting a parallel turn. */
function anyTurnInFlight(): boolean {
  return inFlight.size > 0 || anyRequestInFlight();
}

/**
 * The V1 turn, run into the same placeholder (same request body, parsing and store writes as src/lib/chat/useChat.ts,
 * which stays unchanged). Used only when V2 failed before its first token.
 */
async function requestV1Into(conversationId: string, placeholderId: string, userMessageId: string, outer: AbortController) {
  const conv = getConversation(conversationId);
  if (!conv) return;
  const s = getState();
  const body = buildRequest(conversationId, conv.messages, userMessageId, s.saved.map((i) => i.productId), s.settings.spPlus);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), REQUEST_TIMEOUT_MS);
  const fail = (kind: ChatFailure, serverText?: string) => {
    updateMessage(conversationId, placeholderId, { status: "error", text: failureText(kind, serverText), retryOf: userMessageId });
    if (kind === "unauthorized") goToLogin();
  };
  const stop = () => controller.abort("cancelled");
  outer.signal.addEventListener("abort", stop);
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = (json ?? {}) as { error?: unknown; code?: string };
      fail(statusToFailure(res.status, err.code), typeof err.error === "string" ? err.error : undefined);
      return;
    }
    if (!isChatResponse(json)) {
      fail("invalid_response");
      return;
    }
    const blocks = sanitizeBlocks(json.message.blocks);
    const actions = sanitizeActions(json.actions);
    const lines = applyStoreActions(actions, turnProductIds(blocks, json.message.contextProductIds));
    updateMessage(conversationId, placeholderId, {
      status: "ok",
      text: [json.message.text.trim(), ...lines].filter(Boolean).join("\n\n"),
      blocks,
      mode: json.mode,
      contextProductIds: Array.isArray(json.message.contextProductIds) ? json.message.contextProductIds.filter((x) => typeof x === "string") : [],
      retryOf: undefined,
      actions: actions.filter((a) => a.type === "open_leaflet"),
      modeNotice: typeof json.notice === "string" ? json.notice : undefined,
      catalogMode: undefined,
      archive: undefined,
      engine: "v1",
    } as Partial<Message>);
  } catch {
    fail(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
    outer.signal.removeEventListener("abort", stop);
  }
}

async function requestV2(conversationId: string, placeholderId: string, userMessageId: string) {
  const conv = getConversation(conversationId);
  if (!conv) return;
  const s = getState();
  const req = buildRequest(conversationId, conv.messages, userMessageId, s.saved.map((i) => i.productId), s.settings.spPlus);
  const last = req.messages[req.messages.length - 1];
  const text = last?.role === "user" ? last.text : (conv.messages.find((m) => m.id === userMessageId)?.text ?? "");
  const history = req.messages.slice(0, last?.role === "user" ? -1 : undefined).map((m) => ({ role: m.role, text: m.text }));
  // One turn id per user message: a retry of the same question is the same turn in the server logs and traces.
  const body = { conversationId, turnId: `t-${userMessageId}`, text, history, savedProductIds: req.savedProductIds, spPlus: req.spPlus };

  // `turn` stays registered for the whole turn (V2 stream and, if needed, the V1 fallback) so the composer stays busy.
  const turn = new AbortController();
  setInFlight(conversationId, turn);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort("timeout"), IDLE_TIMEOUT_MS);
  };
  arm();

  let answer = "";
  const blocks: MessageBlock[] = [];
  const actions: ChatAction[] = [];
  let finished = false;
  /** Set when V2 failed before any text: the turn is re-run on V1 after the stream is torn down. */
  let handOff = false;
  /** Set once the server accepted a core-pipeline turn: from then on no V1 hand-off (see PIPELINE_HEADER). */
  let coreAccepted = false;

  const fail = (kind: ChatFailure, serverText?: string) => {
    const interrupted = coreAccepted && (kind === "timeout" || kind === "network" || kind === "invalid_response");
    const line = interrupted ? CORE_INTERRUPTED_TEXT : failureText(kind, serverText);
    if (answer.trim()) {
      // Keep the released (validated) sentences; just add the failure line.
      updateMessage(conversationId, placeholderId, { status: "ok", text: `${answer.trim()}\n\n${line}`, retryOf: undefined, engine: "v2" } as Partial<Message>);
      return;
    }
    if (!coreAccepted && fallsBackToV1(kind)) {
      handOff = true;
      return;
    }
    updateMessage(conversationId, placeholderId, { status: "error", text: line, retryOf: userMessageId });
    if (kind === "unauthorized") goToLogin();
  };

  const apply = (e: V2Event) => {
    if (finished) return;
    if (e.type === "text_delta") {
      answer += e.text;
      updateMessage(conversationId, placeholderId, { status: "ok", text: answer, blocks: sanitizeBlocks(blocks), engine: "v2" } as Partial<Message>);
    } else if (e.type === "block") {
      blocks.push(e.block);
      if (answer) updateMessage(conversationId, placeholderId, { blocks: sanitizeBlocks(blocks) });
    } else if (e.type === "action") {
      actions.push(e.action);
    } else if (e.type === "done") {
      finished = true;
      const acts = sanitizeActions(actions);
      const lines = applyStoreActions(acts, turnProductIds(sanitizeBlocks(blocks), e.contextProductIds));
      const full = [answer.trim(), ...lines].filter(Boolean).join("\n\n");
      updateMessage(conversationId, placeholderId, {
        status: "ok",
        text: full,
        blocks: sanitizeBlocks(blocks),
        mode: e.mode,
        contextProductIds: Array.isArray(e.contextProductIds) ? e.contextProductIds.filter((x) => typeof x === "string") : [],
        retryOf: undefined,
        actions: acts.filter((a) => a.type === "open_leaflet"),
        modeNotice: typeof e.notice === "string" ? e.notice : undefined,
        ...markerPatch(e),
        engine: "v2",
      } as Partial<Message>);
    } else if (e.type === "error") {
      finished = true;
      fail(e.code === "rate_limited" ? "rate_limited" : e.code === "bad_request" ? "bad_request" : "server_error", e.message);
    }
  };

  try {
    const res = await fetch("/api/chat/v2", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      let err: { error?: unknown; code?: string } = {};
      try {
        err = (await res.json()) as typeof err;
      } catch {
        err = {};
      }
      fail(statusToFailure(res.status, err.code), typeof err.error === "string" ? err.error : undefined);
    } else {
      coreAccepted = res.headers?.get?.(PIPELINE_HEADER) === "core";
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const { events, rest } = parseSseFrames(buf);
        buf = rest;
        // Only real events re-arm the idle timer: the server's ": keep-alive" comments keep proxies open but must not
        // hide an engine that has stopped producing anything.
        // A core turn ends itself server-side (deadline), so there every received byte counts as progress.
        if (events.length > 0 || (coreAccepted && value && value.byteLength > 0)) arm();
        for (const e of events) apply(e);
        if (handOff) {
          void reader.cancel().catch(() => undefined);
          break;
        }
      }
      if (!handOff) {
        buf += decoder.decode();
        if (buf.trim()) for (const e of parseSseFrames(`${buf}\n\n`).events) apply(e);
        if (!finished) fail("invalid_response");
      }
    }
  } catch {
    if (!finished) fail(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
  try {
    if (handOff) await requestV1Into(conversationId, placeholderId, userMessageId, turn);
  } finally {
    if (inFlight.get(conversationId) === turn) setInFlight(conversationId, null);
  }
}

function writableConversation(): string {
  const { activeConversationId } = getState();
  if (activeConversationId && isDemoId(activeConversationId)) {
    const demo = getDemoConversation(activeConversationId);
    return demo ? forkConversation(demo) : createConversation();
  }
  if (activeConversationId && getConversation(activeConversationId)) return activeConversationId;
  return createConversation();
}

function sendInto(conversationId: string, text: string) {
  const { userId, placeholderId } = appendTurn(conversationId, text);
  void requestV2(conversationId, placeholderId, userId);
}

/** V2 counterpart of sendMessage (same rules: trimmed, capped, one request per conversation). */
export function sendMessageV2(rawText: string): boolean {
  const text = rawText.trim().slice(0, MAX_INPUT_CHARS);
  if (!text) return false;
  const active = getState().activeConversationId;
  if (active && !isDemoId(active) && inFlight.has(active)) return false;
  const conversationId = writableConversation();
  if (inFlight.has(conversationId)) return false;
  sendInto(conversationId, text);
  return true;
}

/** V2 counterpart of sendFromHome: always a NEW conversation. */
export function sendFromHomeV2(rawText: string): string | null {
  const text = rawText.trim().slice(0, MAX_INPUT_CHARS);
  if (!getState().hydrated || !text || anyTurnInFlight()) return null;
  const conversationId = createConversation();
  sendInto(conversationId, text);
  return conversationId;
}

/** V2 counterpart of retryMessage. */
export function retryMessageV2(conversationId: string, assistantMessageId: string): boolean {
  if (inFlight.has(conversationId)) return false;
  const conv = getConversation(conversationId);
  const msg = conv?.messages.find((m) => m.id === assistantMessageId);
  if (!conv || !msg || msg.status !== "error") return false;
  const userId = msg.retryOf ?? [...conv.messages.slice(0, conv.messages.indexOf(msg))].reverse().find((m) => m.role === "user")?.id;
  if (!userId) return false;
  updateMessage(conversationId, assistantMessageId, { status: "pending", text: "", retryOf: userId });
  void requestV2(conversationId, assistantMessageId, userId);
  return true;
}

// ---------------------------------------------------------------- unified send (init race)

/**
 * A turn sent before the engine probe answered: the user message and placeholder are already on screen; a hold
 * keeps the conversation busy while the probe is awaited (at most ENGINE_PROBE_WAIT_MS), then the turn runs on the
 * answered engine. No answer in time (slow network, hung probe) → V1, the intentional safe fallback.
 */
async function dispatchPendingTurn(conversationId: string, placeholderId: string, userMessageId: string) {
  const hold = new AbortController();
  setInFlight(conversationId, hold);
  const engine = await resolveEngine();
  if (engine === "v2") {
    // requestV2 registers its own turn synchronously (replacing the hold) unless the conversation is gone.
    const run = requestV2(conversationId, placeholderId, userMessageId);
    if (inFlight.get(conversationId) === hold) setInFlight(conversationId, null);
    await run;
    return;
  }
  try {
    await requestV1Into(conversationId, placeholderId, userMessageId, hold);
  } finally {
    if (inFlight.get(conversationId) === hold) setInFlight(conversationId, null);
  }
}

function busyConversation(conversationId: string | null | undefined): boolean {
  return !!conversationId && (inFlight.has(conversationId) || isRequestInFlight(conversationId));
}

function appendTurn(conversationId: string, text: string): { userId: string; placeholderId: string } {
  const now = Date.now();
  const user: Message = { id: newId("m"), role: "user", createdAt: now, text, status: "ok" };
  const placeholder: Message = { id: newId("m"), role: "assistant", createdAt: now + 1, text: "", status: "pending", retryOf: user.id };
  appendMessage(conversationId, user);
  appendMessage(conversationId, placeholder);
  return { userId: user.id, placeholderId: placeholder.id };
}

/** The Chat composer / chips send: V2 or V1 per the cached engine; before the probe answers, see dispatchPendingTurn. */
export function sendChatMessage(rawText: string): boolean {
  if (engineState === "v2") return sendMessageV2(rawText);
  if (engineState === "v1") return sendMessage(rawText);
  const text = rawText.trim().slice(0, MAX_INPUT_CHARS);
  if (!text) return false;
  const active = getState().activeConversationId;
  if (active && !isDemoId(active) && busyConversation(active)) return false;
  const conversationId = writableConversation();
  if (busyConversation(conversationId)) return false;
  const { userId, placeholderId } = appendTurn(conversationId, text);
  void dispatchPendingTurn(conversationId, placeholderId, userId);
  return true;
}

/** The Home composer send (always a NEW conversation): V2 or V1 per the cached engine, else dispatchPendingTurn. */
export function sendChatFromHome(rawText: string): string | null {
  if (engineState === "v2") return sendFromHomeV2(rawText);
  if (engineState === "v1") return sendFromHome(rawText);
  const text = rawText.trim().slice(0, MAX_INPUT_CHARS);
  if (!getState().hydrated || !text || anyTurnInFlight()) return null;
  const conversationId = createConversation();
  const { userId, placeholderId } = appendTurn(conversationId, text);
  void dispatchPendingTurn(conversationId, placeholderId, userId);
  return conversationId;
}

/** Retry of a failed answer: V2 or V1 per the cached engine, else dispatchPendingTurn. */
export function retryChatMessage(conversationId: string, assistantMessageId: string): boolean {
  if (engineState === "v2") return retryMessageV2(conversationId, assistantMessageId);
  if (busyConversation(conversationId)) return false;
  const conv = getConversation(conversationId);
  const msg = conv?.messages.find((m) => m.id === assistantMessageId);
  if (!conv || !msg || msg.status !== "error") return false;
  if (engineState === "v1") {
    const ok = retryMessage(conversationId, assistantMessageId);
    // Stale V2 markers (engine, archive caption) from an earlier attempt must not label the V1 answer.
    if (ok) updateMessage(conversationId, assistantMessageId, { engine: undefined, catalogMode: undefined, archive: undefined } as Partial<Message>);
    return ok;
  }
  const userId = msg.retryOf ?? [...conv.messages.slice(0, conv.messages.indexOf(msg))].reverse().find((m) => m.role === "user")?.id;
  if (!userId) return false;
  updateMessage(conversationId, assistantMessageId, { status: "pending", text: "", retryOf: userId });
  void dispatchPendingTurn(conversationId, assistantMessageId, userId);
  return true;
}
