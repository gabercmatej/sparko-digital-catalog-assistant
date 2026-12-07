/**
 * M11: one conversation that alternates pipelines legacy → core → legacy → core on a shared session store
 * (CHAT_V2_PIPELINE flipped between turns, or a rollback / roll-forward mid-conversation).
 *
 * Contract proven here: no reset, no crash, no CORRUPT_STATE_NOTICE, the shopping list survives every hop and the
 * version counter keeps rising (CAS keeps working). Documented loss: the legacy engine writes its own SessionState
 * shape (normalizeState), so a legacy turn drops the core-only fields `schema`, `opLog`, `pendingUndo` and
 * `lastReceipts`. The next core turn migrates the state again (v2 → v3), so "undo" after a legacy turn is refused
 * with `nothing_to_undo` and receipt replay of turns before the legacy turn is no longer available.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatEngine, EngineEvent, ListReceipt, SessionState } from "@/lib/assistant/v2/contracts";
import { createCoreEngine } from "@/lib/assistant/v2/core/engine";
import { CORRUPT_STATE_NOTICE, readStateV3 } from "@/lib/assistant/v2/core/stateV3";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { JsonCatalogRepository } from "@/lib/catalog/repository";
import type { Catalog, Offer, Placement, Product } from "@/lib/types";

const NOW = new Date("2026-10-28T10:00:00Z");
const CAT = "k1";
const ITEMS: [string, string, number][] = [
  ["mleko", "Polnomastno mleko 1 l", 119],
  ["kosmici", "Koruzni kosmiči 500 g", 149],
  ["maslo", "Maslo 250 g", 299],
  ["kava", "Mleta kava 500 g", 449],
];

function repository() {
  const catalog: Catalog = { id: CAT, retailer: "spar", title: "Katalog k1", issueLabel: "1/26", publishedDate: "2026-10-20", validFrom: "2026-10-20", validTo: "2026-11-10", validityNote: null, pageRules: [], availability: null, homeOrder: 1, sourceFile: "k1.pdf", pdfUrl: "/pdf/k1.pdf", pageCount: 4, cover: { src: "/c.webp", width: 1, height: 1 }, pages: [] };
  const products: Product[] = ITEMS.map(([id, name]) => ({ id, identityKey: id, name, brand: null, line: null, descriptor: null, packSize: "1 kos", quantity: null, categories: ["razno"], aliases: [], image: { src: `/p/${id}.webp`, width: 1, height: 1 }, theme: null, editorialRank: 1, isNew: false, newSource: null }));
  const offers: Offer[] = ITEMS.map(([id, , cents]) => ({ id: `o-${id}`, productId: id, catalogId: CAT, priceCents: cents, priceUnit: "pack", priceKind: "catalog_price", regularPriceCents: null, discountPercent: null, unitPrice: null, conditions: { spPlusRequired: false, couponRequired: false, note: null }, validity: { status: "catalog_default", from: null, to: null }, availability: { restricted: false, note: null }, verification: { status: "verified", checkedOn: "2026-10-20" } }));
  const placements: Placement[] = offers.map((o, i) => ({ id: `pl-${o.id}`, offerId: o.id, catalogId: CAT, pdfPageIndex: i % 4, pdfPageNumber: 1 + (i % 4), printedPageLabel: String(1 + (i % 4)), bbox: { x: 0, y: 0, width: 0.5, height: 0.5 } }));
  return new JsonCatalogRepository({ catalogs: [catalog], products, offers, placements });
}

// ---------------------------------------------------------------- fake model (no network)

type Reply = { text?: string; tools?: [string, unknown][] };
let seq = 0;

function message(r: Reply): Anthropic.Message {
  const content: unknown[] = [];
  if (r.text) content.push({ type: "text", text: r.text, citations: null });
  for (const [name, input] of r.tools ?? []) content.push({ type: "tool_use", id: `tu${++seq}`, name, input });
  return { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: r.tools?.length ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as Anthropic.Message;
}

/** Plays the script in order; once it is used up, every further call answers `rest` (legacy may call more than once). */
function fake(steps: Reply[], rest: Reply = { text: "V redu." }): ModelClient {
  return {
    messages: {
      stream() {
        const final = Promise.resolve(message(steps.shift() ?? rest));
        return { [Symbol.asyncIterator]: async function* () {}, finalMessage: () => final, abort: () => {} } as unknown as ModelStream;
      },
    } as unknown as ModelClient["messages"],
  };
}

const op = (kind: string, product_id = "") => ({ op: kind, product_id, replaces_product_id: "", packs: 0 });

type World = { store: InMemorySessionStore; repo: JsonCatalogRepository };

async function run(engine: ChatEngine, turnId: string, text: string) {
  const events: EngineEvent[] = [];
  for await (const e of engine.run({ userId: "u", conversationId: "c", turnId, text, history: [], spPlus: false, savedProductIds: [], now: NOW })) events.push(e);
  const done = events.find((e) => e.type === "done");
  if (!done) throw new Error(`no done event: ${JSON.stringify(events.filter((e) => e.type === "error"))}`);
  return {
    text: events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join(""),
    receipts: events.filter((e) => e.type === "receipt").map((e) => (e as { receipt: ListReceipt }).receipt),
    errors: events.filter((e) => e.type === "error"),
  };
}

const core = (w: World, turnId: string, text: string, steps: Reply[]) =>
  run(createCoreEngine({ client: fake(steps), repository: w.repo, sessionStore: w.store, now: () => NOW.getTime(), sleep: async () => {}, log: () => {}, timeoutMs: 2000 }), turnId, text);

const legacy = (w: World, turnId: string, text: string) =>
  run(createV2Engine({ client: fake([], { text: "Ni za kaj." }), repository: w.repo, tools: createCatalogTools(w.repo), sessionStore: w.store, now: () => NOW.getTime(), log: () => {} }), turnId, text);

async function stored(w: World): Promise<SessionState & Record<string, unknown>> {
  const s = await w.store.get("u", "c");
  if (!s) throw new Error("no stored state");
  return s as SessionState & Record<string, unknown>;
}

const toBuy = (s: SessionState) => Object.fromEntries((s.basket?.lines ?? []).filter((l) => l.status === "to_buy").map((l) => [l.productId, l.packs]));

describe("M11 legacy ↔ core state round trip", () => {
  it("legacy → core → legacy → core keeps the list, never resets, and loses only the core undo history", async () => {
    const w: World = { store: new InMemorySessionStore(() => NOW.getTime()), repo: repository() };

    // 1. legacy writes a v2 state (no schema field)
    const l1 = await legacy(w, "t1", "Živjo.");
    expect(l1.errors).toEqual([]);
    const s1 = await stored(w);
    expect(s1.schema).toBeUndefined();
    expect(readStateV3(s1).reset).toBe(false);

    // 2. core migrates it and changes the list
    const c2 = await core(w, "t2", "Dodaj maslo in kosmiče.", [{ tools: [["list_ops", { ops: [op("add", "maslo"), op("add", "kosmici")] }]] }, { text: "Dodano." }]);
    expect(c2.text).not.toContain(CORRUPT_STATE_NOTICE);
    expect(c2.receipts.map((r) => r.applied)).toEqual([true, true]);
    const c3 = await core(w, "t3", "Še kavo.", [{ tools: [["list_ops", { ops: [op("add", "kava")] }]] }, { text: "Dodano." }]);
    expect(c3.receipts.map((r) => r.applied)).toEqual([true]);
    const s3 = await stored(w);
    expect(s3.schema).toBe(3);
    expect((s3.opLog as unknown[]).length).toBeGreaterThan(0);
    expect(toBuy(s3)).toEqual({ maslo: 1, kosmici: 1, kava: 1 });

    // 3. legacy reads the v3 state, keeps the list and writes back its own shape (the documented loss)
    const l4 = await legacy(w, "t4", "Hvala.");
    expect(l4.errors).toEqual([]);
    const s4 = await stored(w);
    expect(s4.v).toBeGreaterThan(s3.v);
    expect(toBuy(s4)).toEqual({ maslo: 1, kosmici: 1, kava: 1 });
    expect(s4.schema).toBeUndefined();
    expect(s4.opLog).toBeUndefined();
    expect(s4.pendingUndo).toBeUndefined();
    expect(s4.lastReceipts).toBeUndefined();
    const read4 = readStateV3(s4);
    expect(read4.reset).toBe(false);
    expect(read4.migrated).toBe(true);

    // 4. core again: no reset, the list is intact, undo of the pre-legacy change is refused (history lost), new ops apply
    const c5 = await core(w, "t5", "Prekliči zadnjo spremembo.", [{ tools: [["list_ops", { ops: [op("undo")] }]] }, { text: "Ničesar ni za razveljaviti." }]);
    expect(c5.text).not.toContain(CORRUPT_STATE_NOTICE);
    expect(c5.receipts.map((r) => [r.applied, r.reason])).toEqual([[false, "nothing_to_undo"]]);
    expect(toBuy(await stored(w))).toEqual({ maslo: 1, kosmici: 1, kava: 1 });
    const c6 = await core(w, "t6", "Dodaj mleko.", [{ tools: [["list_ops", { ops: [op("add", "mleko")] }]] }, { text: "Dodano." }]);
    expect(c6.receipts.map((r) => r.applied)).toEqual([true]);
    const s6 = await stored(w);
    expect(s6.schema).toBe(3);
    expect(toBuy(s6)).toEqual({ maslo: 1, kosmici: 1, kava: 1, mleko: 1 });
    expect(s6.v).toBeGreaterThan(s4.v);
  });
});
