/**
 * Browser-facing SSE for /api/chat/v2: an explicit allowlist of fields per engine event type.
 *
 * The engine (src/lib/assistant/v2) emits internal data the browser must not see: `done.usage` (model id, token
 * counts, iterations, cost inputs) and `tool` events (internal tool names, timings). Those stay in the server log.
 * Anything not listed here is dropped, so a new engine field never reaches the browser by default. The evals call the
 * engine directly and are unaffected.
 */
import type { EngineEvent, ListOpKind } from "@/lib/assistant/v2/contracts";

type Of<T extends EngineEvent["type"]> = Extract<EngineEvent, { type: T }>;

/** Browser event shapes (a subset of EngineEvent; `tool` is never forwarded). */
export type BrowserEvent =
  | { type: "status"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "block"; block: Of<"block">["block"] }
  | { type: "action"; action: Of<"action">["action"] }
  | {
      type: "done";
      mode: Of<"done">["mode"];
      notice?: string;
      contextProductIds: string[];
      catalogMode?: Of<"done">["catalogMode"];
      archive?: { validFrom: string; validTo: string; catalogIds?: string[] };
      /** Which engine answered (S7 diagnostics for E2E / evaluation; carries no user or model data). */
      pipeline?: "legacy" | "core";
    }
  | { type: "error"; code: Of<"error">["code"]; message: string }
  /**
   * S7 R4: a committed list op of a core turn. Only the op kind, whether it applied, the list size after it and the
   * lines it touched (product ids + packs, the reviewer's own list) — never opId/turnId, the digest hash or `reason`.
   * The chat UI ignores it today (no visible change); the eval route/http transports ground list claims on it.
   */
  | { type: "receipt"; op: ListOpKind; applied: boolean; lineCount: number; packCount: number; lines: { productId: string; packs: number }[] };

const OP_KINDS: ReadonlySet<string> = new Set<ListOpKind>(["add", "remove", "replace", "set_quantity", "mark_have", "clear", "undo"]);
const MAX_RECEIPT_LINES = 100;
const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

/**
 * One projector per engine event type. The Record type makes a new engine event type a compile error here until
 * someone decides what (if anything) the browser gets.
 */
const PROJECT: { [K in EngineEvent["type"]]: (e: Of<K>) => BrowserEvent | null } = {
  status: (e) => ({ type: "status", text: String(e.text).slice(0, 120) }),
  text_delta: (e) => ({ type: "text_delta", text: e.text }),
  block: (e) => ({ type: "block", block: e.block }),
  action: (e) => ({ type: "action", action: e.action }),
  tool: () => null,
  // S7 §5: L1 → L4 and L5 → L4 requests (REQUESTS.md 2026-12-07); decided by R4: project op, applied, size, lines.
  receipt: (e) => {
    const r = e.receipt as Partial<Of<"receipt">["receipt"]> | undefined;
    if (!r || typeof r.op !== "string" || !OP_KINDS.has(r.op) || typeof r.applied !== "boolean") return null;
    const lines = (Array.isArray(r.lines) ? r.lines : [])
      .filter((l) => l && typeof l.productId === "string" && l.productId.length <= 64)
      .slice(0, MAX_RECEIPT_LINES)
      .map((l) => ({ productId: l.productId, packs: count(l.packs) }));
    return { type: "receipt", op: r.op, applied: r.applied, lineCount: count(r.after?.lineCount), packCount: count(r.after?.packCount), lines };
  },
  done: (e) => {
    const out: BrowserEvent = { type: "done", mode: e.mode, contextProductIds: Array.isArray(e.contextProductIds) ? e.contextProductIds.filter((x) => typeof x === "string") : [] };
    if (typeof e.notice === "string") out.notice = e.notice;
    if (e.pipeline === "legacy" || e.pipeline === "core") out.pipeline = e.pipeline;
    if (e.catalogMode === "archive" || e.catalogMode === "current") out.catalogMode = e.catalogMode;
    if (e.archive && typeof e.archive.validFrom === "string" && typeof e.archive.validTo === "string") {
      out.archive = { validFrom: e.archive.validFrom, validTo: e.archive.validTo };
      if (Array.isArray(e.archive.catalogIds)) out.archive.catalogIds = e.archive.catalogIds.filter((x) => typeof x === "string");
    }
    return out;
  },
  error: (e) => ({ type: "error", code: e.code, message: e.message }),
};

/** Project one engine event to what the browser may see; null means "do not send". Unknown types are dropped. */
export function toBrowserEvent(event: EngineEvent): BrowserEvent | null {
  const project = (PROJECT as Record<string, ((e: EngineEvent) => BrowserEvent | null) | undefined>)[event?.type];
  return project ? project(event) : null;
}

/** SSE frame for the browser, or "" when the event is not forwarded. */
export function toBrowserSse(event: EngineEvent): string {
  const out = toBrowserEvent(event);
  return out ? `event: ${out.type}\ndata: ${JSON.stringify(out)}\n\n` : "";
}

/** Server-log summary of the tool events of one turn (name:ok:ms), never sent to the browser. */
export function toolLogEntry(event: EngineEvent): string | null {
  return event.type === "tool" ? `${event.name}:${event.ok ? "ok" : "err"}:${Math.round(event.ms)}` : null;
}
