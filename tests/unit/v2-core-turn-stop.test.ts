/**
 * Review H1: a core turn stops cleanly. Real core engine + a gated fake model (no network, no sleeps for ordering):
 * - abort (browser gone) → no further model or tool calls, the model stream is aborted, NOTHING is committed;
 * - turn deadline → honest Slovenian text, `done` fallback, NOTHING is committed, no retry;
 * - status events per loop iteration and per tool call;
 * - through handleV2: the account lock stays held until the aborted generator has settled.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { handleV2, type V2Deps } from "@/app/api/chat/v2/handler";
import type { EngineEvent, SessionState, SessionStore } from "@/lib/assistant/v2/contracts";
import { createCoreEngine } from "@/lib/assistant/v2/core/engine";
import { TURN_DEADLINE_TEXT } from "@/lib/assistant/v2/core/renderer";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { JsonCatalogRepository } from "@/lib/catalog/repository";
import type { Catalog, Offer, Placement, Product } from "@/lib/types";

const NOW = new Date("2026-10-28T10:00:00Z");

function repository() {
  const catalog = { id: "k1", retailer: "spar", title: "K", issueLabel: "1/26", publishedDate: "2026-10-20", validFrom: "2026-10-20", validTo: "2026-11-10", validityNote: null, pageRules: [], availability: null, homeOrder: 1, sourceFile: "k.pdf", pdfUrl: "/k.pdf", pageCount: 4, cover: { src: "/c.webp", width: 1, height: 1 }, pages: [] } as unknown as Catalog;
  const product = { id: "maslo", identityKey: "maslo", name: "Maslo 250 g", brand: null, line: null, descriptor: null, packSize: "1 kos", quantity: null, categories: ["razno"], aliases: [], image: { src: "/p.webp", width: 1, height: 1 }, theme: null, editorialRank: 1, isNew: false, newSource: null } as unknown as Product;
  const offer = { id: "o-maslo", productId: "maslo", catalogId: "k1", priceCents: 299, priceUnit: "pack", priceKind: "catalog_price", regularPriceCents: null, discountPercent: null, unitPrice: null, conditions: { spPlusRequired: false, couponRequired: false, note: null }, validity: { status: "catalog_default", from: null, to: null }, availability: { restricted: false, note: null }, verification: { status: "verified", checkedOn: "2026-10-20" } } as unknown as Offer;
  const placement = { id: "pl", offerId: "o-maslo", catalogId: "k1", pdfPageIndex: 0, pdfPageNumber: 1, printedPageLabel: "1", bbox: { x: 0, y: 0, width: 0.5, height: 0.5 } } as Placement;
  return new JsonCatalogRepository({ catalogs: [catalog], products: [product], offers: [offer], placements: [placement] });
}

type Reply = { text?: string; tools?: [string, unknown][] };
let seq = 0;
const message = (r: Reply): Anthropic.Message =>
  ({
    id: "m",
    type: "message",
    role: "assistant",
    model: "fake",
    content: [...(r.text ? [{ type: "text", text: r.text, citations: null }] : []), ...(r.tools ?? []).map(([name, input]) => ({ type: "tool_use", id: `tu${++seq}`, name, input }))],
    stop_reason: r.tools?.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }) as unknown as Anthropic.Message;

/** A model whose every call waits for the test: `started[n]` resolves when call n starts, `answer(n, reply)` ends it. */
function gatedModel() {
  const started: { promise: Promise<void>; resolve: () => void }[] = [];
  const replies: ((r: Reply) => void)[] = [];
  let aborts = 0;
  const slot = (n: number) => {
    while (started.length <= n) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      started.push({ promise, resolve });
    }
    return started[n];
  };
  const client: ModelClient = {
    messages: {
      stream() {
        const n = replies.length;
        const final = new Promise<Anthropic.Message>((resolve) => replies.push((r) => resolve(message(r))));
        final.catch(() => undefined);
        slot(n).resolve();
        return { [Symbol.asyncIterator]: async function* () {}, finalMessage: () => final, abort: () => void aborts++ } as unknown as ModelStream;
      },
    },
  };
  return {
    client,
    calls: () => replies.length,
    aborts: () => aborts,
    started: (n: number) => slot(n).promise,
    answer: (n: number, r: Reply) => replies[n](r),
  };
}

const addMaslo: Reply = { tools: [["list_ops", { ops: [{ op: "add", product_id: "maslo", replaces_product_id: "", packs: 2 }] }]] };
const details: Reply = { tools: [["get_product_details", { product_id: "maslo", include_expired: false }]] };

function setup(deadlineMs?: number) {
  const store = new InMemorySessionStore(() => NOW.getTime());
  const model = gatedModel();
  const engine = createCoreEngine({ client: model.client, repository: repository(), sessionStore: store, now: () => NOW.getTime(), sleep: async () => {}, log: () => {}, timeoutMs: 60_000, deadlineMs });
  return { store, model, engine };
}

const input = (signal?: AbortSignal) => ({ userId: "u", conversationId: "c", turnId: "t-1", text: "Dodaj dve masli na seznam.", history: [], spPlus: false, savedProductIds: [], now: NOW, signal });

/** Drains the generator in the background; resolves with all events once it has settled. */
function drain(gen: AsyncIterable<EngineEvent>) {
  const events: EngineEvent[] = [];
  const settled = (async () => {
    for await (const e of gen) events.push(e);
    return events;
  })();
  return { events, settled };
}

describe("H1 abort: an aborted core turn commits nothing and stops calling the model", () => {
  it("abort while model call #2 runs (after an applied list_ops) → no done, no commit, stream aborted, no call #3", async () => {
    const { store, model, engine } = setup();
    const ac = new AbortController();
    const run = drain(engine.run(input(ac.signal)));
    await model.started(0);
    model.answer(0, addMaslo);
    await model.started(1);
    ac.abort();
    const events = await run.settled;
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(events.some((e) => e.type === "text_delta")).toBe(false);
    expect(model.calls()).toBe(2);
    expect(model.aborts()).toBe(1);
    expect(await store.get("u", "c")).toBeNull();
  });

  it("abort as call #1 returns a tool_use → the tool never runs, nothing committed", async () => {
    const { store, model, engine } = setup();
    const ac = new AbortController();
    const run = drain(engine.run(input(ac.signal)));
    await model.started(0);
    ac.abort();
    model.answer(0, addMaslo);
    const events = await run.settled;
    expect(events.filter((e) => e.type === "receipt")).toEqual([]);
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(model.calls()).toBe(1);
    expect(await store.get("u", "c")).toBeNull();
  });

  it("an already aborted signal makes no model call at all", async () => {
    const { store, model, engine } = setup();
    const ac = new AbortController();
    ac.abort();
    const events = await drain(engine.run(input(ac.signal))).settled;
    expect(events.some((e) => e.type === "done")).toBe(false);
    expect(model.calls()).toBe(0);
    expect(await store.get("u", "c")).toBeNull();
  });
});

describe("H1 deadline: the turn ends honestly, nothing is committed", () => {
  it("a hanging model hits the deadline → TURN_DEADLINE_TEXT + done fallback, one call, no retry, no commit", async () => {
    const { store, model, engine } = setup(30);
    const events = await drain(engine.run(input())).settled;
    const text = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
    expect(text).toBe(TURN_DEADLINE_TEXT);
    expect(events.at(-1)).toMatchObject({ type: "done", mode: "fallback", pipeline: "core" });
    expect(model.calls()).toBe(1);
    expect(model.aborts()).toBe(1);
    expect(await store.get("u", "c")).toBeNull();
  });

  it("list_ops applied, then the deadline during call #2 → nothing committed, no receipt claims a change", async () => {
    const { store, model, engine } = setup(60);
    const run = drain(engine.run(input()));
    await model.started(0);
    model.answer(0, addMaslo);
    const events = await run.settled;
    expect(model.calls()).toBe(2);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe(TURN_DEADLINE_TEXT);
    expect(await store.get("u", "c")).toBeNull();
  });
});

describe("H1 status events", () => {
  it("one status per tool call and per further loop iteration", async () => {
    const { store, model, engine } = setup();
    const run = drain(engine.run(input()));
    await model.started(0);
    model.answer(0, details);
    await model.started(1);
    model.answer(1, addMaslo);
    await model.started(2);
    model.answer(2, { text: "Urejeno." });
    const events = await run.settled;
    const statuses = events.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
    expect(statuses).toContain("Preverjam izdelek …");
    expect(statuses).toContain("Urejam seznam …");
    expect(statuses.filter((s) => s === "Preverjam podatke …").length).toBeGreaterThanOrEqual(2); // iterations 2 and 3
    expect(events.at(-1)?.type).toBe("done");
    const s = (await store.get("u", "c")) as SessionState | null;
    expect(s?.basket?.lines.map((l) => [l.productId, l.packs])).toEqual([["maslo", 2]]);
  });
});

describe("H1 lock: handleV2 keeps the account lock until the aborted core turn has settled", () => {
  it("abort mid-turn → a second turn gets 409 while the generator is still settling; released afterwards; nothing committed", async () => {
    const inner = new InMemorySessionStore(() => NOW.getTime());
    let openGate!: () => void;
    const gate = new Promise<void>((r) => (openGate = r));
    let getEntered!: () => void;
    const entered = new Promise<void>((r) => (getEntered = r));
    // A slow session store read: the generator is stuck in it when the browser goes away.
    const store: SessionStore = {
      get: async (u, c) => {
        getEntered();
        await gate;
        return inner.get(u, c);
      },
      put: (u, c, s, v) => inner.put(u, c, s, v),
      delete: (u, c) => inner.delete(u, c),
    };
    const model = gatedModel();
    const held = new Map<string, string>();
    const turnLock = {
      async acquire(k: string) {
        if (held.has(k)) return null;
        const t = `tok-${held.size + 1}-${k}`;
        held.set(k, t);
        return t;
      },
      async release(k: string, t: string) {
        if (held.get(k) === t) held.delete(k);
      },
    };
    const deps: V2Deps = {
      env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development", CHAT_V2_PIPELINE: "core" },
      rejectUnauthenticated: async () => null,
      account: async () => ({ id: "acc-1", username: "Ana", role: "reviewer" }) as never,
      burst: () => ({ allowed: true }),
      liveQuota: async () => ({ allowed: true }),
      engine: () => createCoreEngine({ client: model.client, repository: repository(), sessionStore: store, now: () => NOW.getTime(), sleep: async () => {}, log: () => {}, timeoutMs: 60_000 }),
      turnLock,
    };
    const req = (signal?: AbortSignal) =>
      new Request("http://localhost/api/chat/v2", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" }, body: JSON.stringify({ conversationId: "conv-1", turnId: "t-m1", text: "Dodaj dve masli.", history: [] }), signal });

    const ac = new AbortController();
    const res = await handleV2(req(ac.signal), deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Sparko-Pipeline")).toBe("core");
    const reader = res.body!.getReader();
    const pump = (async () => {
      try {
        for (;;) if ((await reader.read()).done) break;
      } catch {
        /* cancelled */
      }
    })();
    await entered;
    ac.abort();
    await reader.cancel().catch(() => undefined);
    await pump;
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));

    expect(held.size).toBe(1); // still protecting the running turn
    const second = await handleV2(req(), deps);
    expect(second.status).toBe(409);
    await second.text();

    openGate();
    for (let i = 0; i < 50 && held.size > 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(held.size).toBe(0);
    expect(model.calls()).toBe(0);
    expect(await inner.get("acc-1", "conv-1")).toBeNull();
  });
});
