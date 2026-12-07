/**
 * Transcript recorders for the v2 runner (Lead 5, S7). Each records one case into a `Transcript` from the engine's
 * public event stream; only the in-process transports can also see tool facts and the session after the turn.
 *
 *   inproc  createV2Engine(...).run() directly; facts tapped from the catalog tools, stateAfter from the session store.
 *   route   the real POST /api/chat/v2 handler (handleV2) with stub gates, parsed from its browser SSE. Facts and
 *           state are still tapped in-process (same engine instance), but text/blocks/actions/done come from the SSE.
 *   http    a running server (--base-url); SSE only, so facts and stateAfter are null (the scorer marks them unmeasured).
 *
 * Money: the caller passes `client`. null = deterministic fallback (0 USD). A live client is only ever built by run.ts
 * after openPaidGate(); every turn asserts room first and records done.usage.costUsd afterwards (fail closed).
 */
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import type { ChatEngine, EngineEvent, SessionState, ToolDefinition } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { createCoreEngine } from "@/lib/assistant/v2/core/engine";
import type { ModelClient } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import type { PaidGate } from "./paid";
import type { BlockLike, EvalCase, FactLike, SessionDigest, Transcript, TurnRecord } from "./types";

export type Transport = "inproc" | "route" | "http";

export type RecordOptions = {
  transport: Transport;
  /** null = deterministic fallback. Non-null only behind an open paid gate. */
  client: ModelClient | null;
  gate?: PaidGate | null;
  /** http transport only. */
  baseUrl?: string;
  cookie?: string;
  /** Which engine to record (inproc / route). Default legacy; http records whatever the server runs. */
  pipeline?: "legacy" | "core";
};

const USER_ID = "eval-v2-user";

/** Case clocks are dates; turns run at 12:00 Ljubljana (11:00Z), like tests/current. A full ISO clock is used as is. */
export function clockMs(clock: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(clock) ? `${clock}T11:00:00Z` : clock);
}

export function digestState(s: SessionState | null): SessionDigest | null {
  if (!s) return null;
  const lines = (s.basket?.lines ?? []).filter((l) => l.status === "to_buy").map((l) => ({ productId: l.productId, packs: l.packs }));
  return {
    basketProductIds: lines.map((l) => l.productId),
    basketLines: lines,
    budgetCents: s.constraints?.budgetCents ?? s.basket?.budgetCents ?? null,
    servings: s.constraints?.servings ?? null,
    diet: [...(s.constraints?.diet ?? [])],
  };
}

/** Parses an SSE body into engine-shaped events (the browser subset). */
export function parseSse(body: string): EngineEvent[] {
  const out: EngineEvent[] = [];
  for (const frame of body.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data) as EngineEvent);
    } catch {
      /* a malformed frame is dropped; the turn then lacks whatever it carried */
    }
  }
  return out;
}

function emptyRecord(turnId: string, user: string): TurnRecord {
  return { turnId, user, text: "", blocks: [], actions: [], receipts: [], done: null, error: null, facts: null, stateAfter: null, ms: 0 };
}

/** Folds events into a record. Unknown event types (e.g. a future `receipt`) are kept when they look like one. */
export function applyEvent(rec: TurnRecord, e: EngineEvent | ({ type: string } & Record<string, unknown>)): void {
  const ev = e as { type: string } & Record<string, unknown>;
  switch (ev.type) {
    case "text_delta":
      rec.text += String(ev.text ?? "");
      break;
    case "block":
      rec.blocks.push(ev.block as BlockLike);
      break;
    case "action":
      rec.actions.push(ev.action as TurnRecord["actions"][number]);
      break;
    case "receipt":
      rec.receipts.push((ev.receipt ?? ev) as TurnRecord["receipts"][number]);
      break;
    case "done":
      rec.done = {
        mode: String(ev.mode),
        notice: ev.notice as string | undefined,
        contextProductIds: ev.contextProductIds as string[] | undefined,
        catalogMode: ev.catalogMode as string | undefined,
        archive: ev.archive as NonNullable<TurnRecord["done"]>["archive"],
        pipeline: ev.pipeline as string | undefined,
        factIds: ev.factIds as string[] | undefined,
        usage: ev.usage as NonNullable<TurnRecord["done"]>["usage"],
      };
      break;
    case "error":
      rec.error = { code: String(ev.code), message: String(ev.message ?? "") };
      break;
  }
}

/** Catalog tools whose successful results' ledger facts are copied into `sink` (the engine still wraps them). */
function tappedTools(sink: { facts: FactLike[] }): ToolDefinition[] {
  return createCatalogTools().map((t) => ({
    ...t,
    run: async (input: unknown, ctx: Parameters<ToolDefinition["run"]>[1]) => {
      const r = await t.run(input, ctx);
      if (r.ok) sink.facts.push(...(r.facts as FactLike[]));
      return r;
    },
  }));
}

/** Engine wrapper that charges the paid gate from done.usage before the route strips it. */
function metered(engine: ChatEngine, gate: PaidGate | null | undefined, what: string): ChatEngine {
  if (!gate) return engine;
  return {
    ...engine,
    run: (input) =>
      (async function* () {
        gate.assertRoom();
        for await (const e of engine.run(input)) {
          if (e.type === "done") gate.record(e.usage?.costUsd ?? (e.mode === "fallback" ? 0 : null), `${what} ${input.turnId}`);
          yield e;
        }
      })(),
  };
}

export async function recordCase(c: EvalCase, opts: RecordOptions): Promise<Transcript> {
  const now = clockMs(c.clock);
  if (!Number.isFinite(now)) throw new Error(`case ${c.id}: bad clock`);
  const store = new InMemorySessionStore(() => now);
  const sink = { facts: [] as FactLike[] };
  const engine = metered(
    (opts.pipeline === "core" ? createCoreEngine : createV2Engine)({ client: opts.client, sessionStore: store, now: () => now, tools: tappedTools(sink), log: () => {} }),
    opts.gate,
    c.id,
  );
  const conversationId = `eval-${c.id}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  const history: { role: "user" | "assistant"; text: string }[] = [];
  const saved = new Set(c.savedProductIds);
  const turns: TurnRecord[] = [];

  for (let i = 0; i < c.turns.length; i++) {
    const turnId = `t${i}`;
    const user = c.turns[i].user;
    const rec = emptyRecord(turnId, user);
    sink.facts = [];
    const t0 = performance.now();
    const input = { userId: USER_ID, conversationId, turnId, text: user, history: history.slice(), spPlus: c.spPlus, savedProductIds: [...saved], now: new Date(now) };
    if (opts.transport === "inproc") {
      for await (const e of engine.run(input)) applyEvent(rec, e);
    } else {
      const body = JSON.stringify({ conversationId, turnId, text: user, history: input.history, savedProductIds: input.savedProductIds, spPlus: c.spPlus });
      let sse: string;
      if (opts.transport === "route") {
        const deps: V2Deps = {
          env: { CHAT_V2_MODE: "all", NODE_ENV: "test" },
          rejectUnauthenticated: async () => null,
          account: async () => ({ id: USER_ID, username: "eval-v2", role: "reviewer" }),
          burst: () => ({ allowed: true }),
          liveQuota: async () => ({ allowed: true }),
          // The handler's opts would let the engine build its own SDK client: ignore them, use ours.
          // The handler stamps the turn with the server day (S7 clock contract); a case carries its own clock, so
          // the recorder puts it back before the engine sees the turn. Gates and the browser projection still run.
          engine: () => ({ ...engine, run: (inp) => engine.run({ ...inp, now: new Date(now) }) }),
        };
        const res = await handleV2(new Request("http://eval.local/api/chat/v2", { method: "POST", headers: { "content-type": "application/json", host: "eval.local", origin: "http://eval.local" }, body }), deps);
        sse = res.status === 200 ? await res.text() : "";
        if (res.status !== 200) rec.error = { code: `http_${res.status}`, message: "route refused" };
      } else {
        if (!opts.baseUrl) throw new Error("--via http needs --base-url");
        const res = await fetch(new URL("/api/chat/v2", opts.baseUrl), { method: "POST", headers: { "content-type": "application/json", origin: new URL(opts.baseUrl).origin, ...(opts.cookie ? { cookie: opts.cookie } : {}) }, body });
        sse = res.status === 200 ? await res.text() : "";
        if (res.status !== 200) rec.error = { code: `http_${res.status}`, message: "server refused" };
      }
      for (const e of parseSse(sse)) applyEvent(rec, e);
    }
    rec.ms = Math.round(performance.now() - t0);
    if (opts.transport !== "http") {
      rec.facts = sink.facts.slice();
      rec.stateAfter = digestState(await store.get(USER_ID, conversationId));
    }
    // The client keeps saved products from save/remove actions.
    for (const a of rec.actions) {
      if (a.type === "save" && a.productId) saved.add(a.productId);
      if (a.type === "remove" && a.productId) saved.delete(a.productId);
    }
    history.push({ role: "user", text: user }, { role: "assistant", text: rec.text });
    turns.push(rec);
  }
  return { caseId: c.id, turns };
}
