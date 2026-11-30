"use client";
/**
 * C5 — the dev-only V2 chat switch (no visual change). V2 is used only when ALL hold:
 *  1. a development build (`process.env.NODE_ENV !== "production"` is inlined, so production bundles drop this path);
 *  2. the browser opted in with `?chat=v2` (persisted in localStorage; `?chat=v1` switches back);
 *  3. GET /api/chat/v2 answers 200 (CHAT_V2_ENABLED=1, signed in). The server re-checks every request anyway.
 * Otherwise the V1 functions from src/lib/chat/useChat.ts are used unchanged.
 *
 * Messages are written through the same store functions as V1, so rendering, history and persistence are identical.
 * The V2 answer streams: the placeholder stays "pending" (typing dots) until the first validated sentence arrives.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { getDemoConversation, isDemoId } from "@/lib/demo-conversations";
import { buildRequest, failureText, MAX_INPUT_CHARS, removeResultLine, sanitizeActions, sanitizeBlocks, saveResultLine, statusToFailure, type ChatFailure } from "@/lib/chat/messages";
import { appendMessage, createConversation, forkConversation, getConversation, getState, newId, removeProduct, saveProduct, updateMessage } from "@/lib/store/store";
import type { ChatAction, Message, MessageBlock } from "@/lib/types";

const STORAGE_KEY = "sparko:chat-engine";
/** No event for this long → the turn is treated as timed out (the server's own budget is shorter). */
const IDLE_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------- flag

let probe: Promise<boolean> | null = null;

function optedIn(): boolean {
  if (process.env.NODE_ENV === "production" || typeof window === "undefined") return false;
  try {
    const q = new URLSearchParams(window.location.search).get("chat");
    if (q === "v2") window.localStorage.setItem(STORAGE_KEY, "v2");
    else if (q === "v1") window.localStorage.removeItem(STORAGE_KEY);
    return window.localStorage.getItem(STORAGE_KEY) === "v2";
  } catch {
    return false;
  }
}

async function probeServer(): Promise<boolean> {
  try {
    const res = await fetch("/api/chat/v2", { method: "GET", cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  }
}

/** True when this browser should use Chat V2 (dev builds only; false during SSR and the first render). */
export function useChatV2Enabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (process.env.NODE_ENV === "production" || !optedIn()) return;
    let alive = true;
    probe ??= probeServer();
    void probe.then((ok) => {
      if (alive) setEnabled(ok);
    });
    return () => {
      alive = false;
    };
  }, []);
  return enabled;
}

// ---------------------------------------------------------------- SSE

type V2Event =
  | { type: "status"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "block"; block: MessageBlock }
  | { type: "action"; action: ChatAction }
  | { type: "tool"; name: string; ok: boolean; ms: number }
  | { type: "done"; mode: "live" | "fallback"; notice?: string; contextProductIds: string[] }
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

async function requestV2(conversationId: string, placeholderId: string, userMessageId: string) {
  const conv = getConversation(conversationId);
  if (!conv) return;
  const s = getState();
  const req = buildRequest(conversationId, conv.messages, userMessageId, s.saved.map((i) => i.productId), s.settings.spPlus);
  const last = req.messages[req.messages.length - 1];
  const text = last?.role === "user" ? last.text : (conv.messages.find((m) => m.id === userMessageId)?.text ?? "");
  const history = req.messages.slice(0, last?.role === "user" ? -1 : undefined).map((m) => ({ role: m.role, text: m.text }));
  const body = { conversationId, turnId: newId("t"), text, history, savedProductIds: req.savedProductIds, spPlus: req.spPlus };

  const controller = new AbortController();
  setInFlight(conversationId, controller);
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

  const fail = (kind: ChatFailure, serverText?: string) => {
    if (answer.trim()) {
      // Keep the released (validated) sentences; just add the failure line.
      updateMessage(conversationId, placeholderId, { status: "ok", text: `${answer.trim()}\n\n${failureText(kind, serverText)}`, retryOf: undefined } as Partial<Message>);
      return;
    }
    updateMessage(conversationId, placeholderId, { status: "error", text: failureText(kind, serverText), retryOf: userMessageId });
  };

  const apply = (e: V2Event) => {
    if (e.type === "text_delta") {
      answer += e.text;
      updateMessage(conversationId, placeholderId, { status: "ok", text: answer, blocks: sanitizeBlocks(blocks) });
    } else if (e.type === "block") {
      blocks.push(e.block);
      if (answer) updateMessage(conversationId, placeholderId, { blocks: sanitizeBlocks(blocks) });
    } else if (e.type === "action") {
      actions.push(e.action);
    } else if (e.type === "done") {
      finished = true;
      const acts = sanitizeActions(actions);
      const lines: string[] = [];
      for (const a of acts) {
        if (a.type === "save") lines.push(saveResultLine(a.productId, saveProduct(a.productId)));
        else if (a.type === "remove") lines.push(removeResultLine(a.productId, removeProduct(a.productId)));
      }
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
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      buf += decoder.decode(value, { stream: true });
      const { events, rest } = parseSseFrames(buf);
      buf = rest;
      for (const e of events) apply(e);
    }
    buf += decoder.decode();
    if (buf.trim()) for (const e of parseSseFrames(`${buf}\n\n`).events) apply(e);
    if (!finished) fail("invalid_response");
  } catch {
    if (!finished) fail(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
    if (inFlight.get(conversationId) === controller) setInFlight(conversationId, null);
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
  const now = Date.now();
  const user: Message = { id: newId("m"), role: "user", createdAt: now, text, status: "ok" };
  const placeholder: Message = { id: newId("m"), role: "assistant", createdAt: now + 1, text: "", status: "pending", retryOf: user.id };
  appendMessage(conversationId, user);
  appendMessage(conversationId, placeholder);
  void requestV2(conversationId, placeholder.id, user.id);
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
  if (!getState().hydrated || !text) return null;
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
