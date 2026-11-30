"use client";
/**
 * The single client-side store for saved products, conversations and settings.
 * All views (chat cards, carousel, Moj katalog, leaflet) read and mutate through here,
 * so saved state is always consistent. Persisted to versioned localStorage.
 */
import { useSyncExternalStore } from "react";
import { getPrimaryOffer, getProduct, knownProductIds } from "../catalog";
import type { Conversation, Message, SpPlusSetting } from "../types";
import {
  announceSession,
  emptyState,
  isForeignSession,
  load,
  quarantineLegacy,
  save,
  SESSION_SCOPE_KEY,
  userStorageKey,
  type PersistedState,
} from "./persistence";

export type Toast = {
  id: string;
  text: string;
  action?: { label: string; run: () => void };
};

/** Fired once per real save/navigation so the leaflet can pulse exactly once. */
export type HighlightEvent = { productId: string; nonce: number; reason: "saved" | "navigate" };

export type StoreState = PersistedState & {
  hydrated: boolean;
  storageStatus: "ok" | "unavailable" | "quota" | "recovered";
  toasts: Toast[];
  highlight: HighlightEvent | null;
};

// Saved items may point at historical (41/26, 14/26) products: they stay, shown as an expired offer.
const knownIds = knownProductIds as Set<string>;

let state: StoreState = { ...emptyState(), hydrated: false, storageStatus: "ok", toasts: [], highlight: null };
const listeners = new Set<() => void>();
const serverSnapshot: StoreState = state;

function emit() {
  for (const l of listeners) l();
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** localStorage key of the signed-in account (set by hydrate(scope)); null = nobody, nothing is persisted. */
let currentKey: string | null = null;
/** Opaque scope behind currentKey (compared with the cross-tab session marker). */
let currentScope: string | null = null;
let listenerInstalled = false;
const sessionListeners = new Set<() => void>();

function persist() {
  if (!currentKey) return;
  const { v, saved, conversations, activeConversationId, settings } = state;
  const result = save(storage(), currentKey, { v, saved, conversations, activeConversationId, settings });
  if (result !== "ok" && state.storageStatus !== result) {
    state = { ...state, storageStatus: result };
  } else if (result === "ok" && state.storageStatus !== "ok" && state.storageStatus !== "recovered") {
    state = { ...state, storageStatus: "ok" };
  }
}

function set(patch: Partial<StoreState>, opts: { persist?: boolean } = { persist: true }) {
  state = { ...state, ...patch };
  if (opts.persist !== false && state.hydrated) persist();
  emit();
}

export function newId(prefix: string): string {
  const rnd = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}-${rnd}`;
}

// ---------------------------------------------------------------- hydration

function blankState(): StoreState {
  return { ...emptyState(), hydrated: false, storageStatus: "ok", toasts: [], highlight: null };
}

/** Drop this tab's account (no broadcast: the change came from elsewhere) and tell the shell to reload. */
function dropForeignSession() {
  currentKey = null;
  currentScope = null;
  state = blankState();
  emit();
  for (const l of sessionListeners) l();
}

/**
 * Cross-tab sync: only the CURRENT account's key (or a full clear) is ever reloaded; other users' keys are ignored.
 * A different account or a logout announced by another tab drops this tab's state immediately.
 */
function onStorageEvent(e: StorageEvent) {
  if (!currentKey) return;
  if (e.key === SESSION_SCOPE_KEY) {
    if (isForeignSession(currentScope, e.newValue)) dropForeignSession();
    return;
  }
  if (e.key !== null && e.key !== currentKey) return;
  const { state: fresh } = load(storage(), currentKey, knownIds);
  state = { ...state, ...fresh };
  emit();
}

/**
 * Load the signed-in account's state. `scope` is the opaque per-account storage scope computed on the server
 * (src/lib/storageScope.ts). Calling it again with the same scope is a no-op; with a different scope (account switch)
 * the in-memory state of the previous account is dropped BEFORE the new one is loaded, so nothing leaks across
 * accounts. An invalid / missing scope leaves the store empty and unpersisted.
 */
export function hydrate(scope: string | null | undefined) {
  const key = userStorageKey(scope);
  if (state.hydrated && key === currentKey) return;
  const store = storage();
  quarantineLegacy(store);
  currentKey = key;
  currentScope = key ? (scope as string) : null;
  if (!key) {
    state = blankState();
    emit();
    return;
  }
  const { state: loaded, status } = load(store, key, knownIds);
  state = {
    ...blankState(),
    ...loaded,
    hydrated: true,
    storageStatus: status === "unavailable" ? "unavailable" : status === "recovered" ? "recovered" : "ok",
  };
  announceSession(store, currentScope);
  emit();
  if (!listenerInstalled && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    listenerInstalled = true;
    window.addEventListener("storage", onStorageEvent);
  }
}

/**
 * Forget the signed-in account in memory (logout). The account's localStorage entry stays (it is theirs and comes
 * back on their next login); nothing is written after this until the next hydrate(scope).
 */
export function signOutStore() {
  announceSession(storage(), null);
  currentKey = null;
  currentScope = null;
  state = blankState();
  emit();
}

/**
 * Subscribe to "this tab's account was dropped because another tab logged out or signed in as someone else".
 * The shell reloads so the server decides what to show (login page or the new account).
 */
export function onForeignSession(cb: () => void): () => void {
  sessionListeners.add(cb);
  return () => {
    sessionListeners.delete(cb);
  };
}

/** Re-check the cross-tab marker (tab regained focus / became visible, in case a storage event was missed). */
export function recheckSession(): boolean {
  if (!currentKey) return false;
  let announced: string | null = null;
  try {
    announced = storage()?.getItem(SESSION_SCOPE_KEY) ?? null;
  } catch {
    return false;
  }
  if (!isForeignSession(currentScope, announced)) return false;
  dropForeignSession();
  return true;
}

// ---------------------------------------------------------------- toasts

export function showToast(text: string, action?: Toast["action"], ttlMs = 5000) {
  const id = newId("t");
  set({ toasts: [...state.toasts.slice(-2), { id, text, action }] }, { persist: false });
  if (typeof window !== "undefined") window.setTimeout(() => dismissToast(id), ttlMs);
  return id;
}
export function dismissToast(id: string) {
  if (!state.toasts.some((t) => t.id === id)) return;
  set({ toasts: state.toasts.filter((t) => t.id !== id) }, { persist: false });
}

// ---------------------------------------------------------------- saved products

export function isSaved(productId: string, s: StoreState = state): boolean {
  return s.saved.some((i) => i.productId === productId);
}

/**
 * Idempotent save. Returns "saved" on a real mutation, "already" if present, "unknown" for invalid IDs.
 * Only call after a real user click or explicit command.
 */
export function saveProduct(productId: string, opts: { toast?: boolean; savedAt?: number } = {}): "saved" | "already" | "unknown" {
  const product = getProduct(productId);
  const offer = getPrimaryOffer(productId);
  if (!product || !offer) return "unknown";
  if (isSaved(productId)) return "already";
  const item = { productId, offerId: offer.id, savedAt: opts.savedAt ?? Date.now() };
  set({ saved: [...state.saved, item], highlight: { productId, nonce: Date.now(), reason: "saved" } });
  if (opts.toast !== false) {
    showToast(`${product.name} je v Mojem katalogu.`, { label: "Razveljavi", run: () => removeProduct(productId, { toast: false }) });
  }
  return "saved";
}

export function removeProduct(productId: string, opts: { toast?: boolean } = {}): boolean {
  const item = state.saved.find((i) => i.productId === productId);
  if (!item) return false;
  set({ saved: state.saved.filter((i) => i.productId !== productId) });
  const product = getProduct(productId);
  if (opts.toast !== false && product) {
    showToast(`${product.name} odstranjen iz Mojega kataloga.`, {
      label: "Razveljavi",
      run: () => saveProduct(productId, { toast: false, savedAt: item.savedAt }),
    });
  }
  return true;
}

export function toggleProduct(productId: string) {
  return isSaved(productId) ? removeProduct(productId) : saveProduct(productId);
}

/** Request a one-time leaflet pulse for a product (e.g. after "Poglej v SPAR katalogu"). */
export function requestHighlight(productId: string) {
  set({ highlight: { productId, nonce: Date.now(), reason: "navigate" } }, { persist: false });
}

/** Clears the demo selection (saved products) only. Conversations are untouched. */
export function resetSelection() {
  set({ saved: [] });
}

// ---------------------------------------------------------------- conversations

export function createConversation(title = "Nov pogovor", messages: Message[] = [], forkedFrom?: string): string {
  const now = Date.now();
  const conv: Conversation = { id: newId("c"), kind: "user", title, createdAt: now, updatedAt: now, messages, ...(forkedFrom ? { forkedFrom } : {}) };
  set({ conversations: [conv, ...state.conversations], activeConversationId: conv.id });
  return conv.id;
}

/** Copy a demo (or any) conversation into a new user conversation; the original is untouched. */
export function forkConversation(source: Conversation): string {
  const copy = source.messages.map((m) => ({ ...m, id: newId("m") }));
  return createConversation(source.title, copy, source.id);
}

/** Start a fresh chat. Saved products are preserved. Empty user conversations are reused. */
export function startNewChat() {
  set({ activeConversationId: null });
}

export function setActiveConversation(id: string | null) {
  set({ activeConversationId: id });
}

export function getConversation(id: string): Conversation | undefined {
  return state.conversations.find((c) => c.id === id);
}

function updateConversation(id: string, fn: (c: Conversation) => Conversation) {
  let changed = false;
  const conversations = state.conversations.map((c) => {
    if (c.id !== id) return c;
    changed = true;
    return fn(c);
  });
  if (changed) set({ conversations });
  return changed;
}

export function appendMessage(conversationId: string, message: Message): boolean {
  return updateConversation(conversationId, (c) => {
    const isFirstUser = message.role === "user" && !c.messages.some((m) => m.role === "user") && !c.forkedFrom;
    return {
      ...c,
      title: isFirstUser ? titleFrom(message.text) : c.title,
      messages: [...c.messages, message],
      updatedAt: Date.now(),
    };
  });
}

export function updateMessage(conversationId: string, messageId: string, patch: Partial<Message>): boolean {
  return updateConversation(conversationId, (c) => ({
    ...c,
    messages: c.messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m)),
    updatedAt: Date.now(),
  }));
}

export function removeMessage(conversationId: string, messageId: string): boolean {
  return updateConversation(conversationId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== messageId) }));
}

export function deleteConversation(id: string) {
  set({
    conversations: state.conversations.filter((c) => c.id !== id),
    activeConversationId: state.activeConversationId === id ? null : state.activeConversationId,
  });
}

/** Deletes the tester's own conversations only. Saved products are untouched. */
export function deleteUserConversations() {
  set({ conversations: [], activeConversationId: null });
}

function titleFrom(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > 48 ? `${t.slice(0, 46)}…` : t || "Nov pogovor";
}

// ---------------------------------------------------------------- settings

export function setSpPlus(value: SpPlusSetting) {
  set({ settings: { ...state.settings, spPlus: value } });
}
export function markLeafletHintSeen() {
  if (state.settings.leafletHintSeen) return;
  set({ settings: { ...state.settings, leafletHintSeen: true } });
}

// ---------------------------------------------------------------- React binding

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
export function getState(): StoreState {
  return state;
}

/** Subscribe to the whole store (re-renders on any change). Select inside the component. */
export function useStore(): StoreState {
  return useSyncExternalStore(subscribe, getState, () => serverSnapshot);
}

/** Test helper: reset module state. */
export function __resetForTests() {
  currentKey = null;
  state = { ...emptyState(), hydrated: true, storageStatus: "ok", toasts: [], highlight: null };
  emit();
}
