/**
 * S7 core pipeline — scripted multi-turn scenarios with a fake model (C5, C6, C7).
 *
 * The fake model is a script: it decides which tools to call and what to answer. These tests therefore prove the
 * tools, the state, the validator, the renderer, CAS and idempotency — not language understanding.
 */
import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
// R6-09: lets one test poison the (otherwise deterministic) degraded text with an amount no tool returned.
const degradedPoison = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/assistant/v2/core/degraded", async (importOriginal) => {
  const m = await importOriginal<typeof import("@/lib/assistant/v2/core/degraded")>();
  return { ...m, degradedAnswer: async (...a: Parameters<typeof m.degradedAnswer>) => { const r = await m.degradedAnswer(...a); return degradedPoison.on && r ? { ...r, text: `${r.text} Maslo stane 9,99 €.` } : r; } };
});
import type { ChatEngine, EngineEvent, ListReceipt, SessionState } from "@/lib/assistant/v2/contracts";
import { createCoreEngine } from "@/lib/assistant/v2/core/engine";
import { LIST_UNCHANGED_TEXT } from "@/lib/assistant/v2/core/degraded";
import { COMMIT_FAILED_TEXT, STATE_INVALID_TEXT } from "@/lib/assistant/v2/core/renderer";
import { FALLBACK_NOTICE } from "@/lib/assistant/v2/fallback";
import { CORRUPT_STATE_NOTICE, type StateV3 } from "@/lib/assistant/v2/core/stateV3";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { JsonCatalogRepository } from "@/lib/catalog/repository";
import type { Catalog, Offer, Placement, Product } from "@/lib/types";

// ---------------------------------------------------------------- synthetic catalog

const catalog = (id: string, over: Partial<Catalog> = {}): Catalog => ({ id, retailer: "spar", title: `Katalog ${id}`, issueLabel: "1/26", publishedDate: "2026-11-01", validFrom: "2026-11-01", validTo: "2026-11-10", validityNote: null, pageRules: [], availability: null, homeOrder: 1, sourceFile: `${id}.pdf`, pdfUrl: `/pdf/${id}.pdf`, pageCount: 4, cover: { src: "/c.webp", width: 1, height: 1 }, pages: [], ...over });
const product = (id: string, over: Partial<Product> = {}): Product => ({ id, identityKey: id, name: id, brand: null, line: null, descriptor: null, packSize: "1 kos", quantity: null, categories: ["razno"], aliases: [], image: { src: `/p/${id}.webp`, width: 1, height: 1 }, theme: null, editorialRank: 1, isNew: false, newSource: null, ...over });
const offer = (id: string, productId: string, catalogId: string, over: Partial<Offer> = {}): Offer => ({ id, productId, catalogId, priceCents: 100, priceUnit: "pack", priceKind: "catalog_price", regularPriceCents: null, discountPercent: null, unitPrice: null, conditions: { spPlusRequired: false, couponRequired: false, note: null }, validity: { status: "catalog_default", from: null, to: null }, availability: { restricted: false, note: null }, verification: { status: "verified", checkedOn: "2026-11-01" }, ...over });
const placement = (offerId: string, catalogId: string, page: number): Placement => ({ id: `pl-${offerId}-${page}`, offerId, catalogId, pdfPageIndex: page - 1, pdfPageNumber: page, printedPageLabel: String(page), bbox: { x: 0, y: 0, width: 0.5, height: 0.5 } });

const NOW = new Date("2026-10-28T10:00:00Z");
const CAT = "k1";
const ITEMS: [string, string, number, Partial<Offer>?][] = [
  ["mleko-polnomastno", "Polnomastno mleko 1 l", 119],
  ["mleko-brez-laktoze", "Mleko brez laktoze 1 l", 139],
  ["kosmici", "Koruzni kosmiči 500 g", 149],
  ["kruh-toast", "Toast kruh 500 g", 199],
  ["jogurt-brez-laktoze", "Jogurt brez laktoze 150 g", 79],
  ["marmelada-jagoda", "Jagodna marmelada 450 g", 249],
  ["marmelada-marelica", "Marelična marmelada 450 g", 189],
  ["maslo", "Maslo 250 g", 299],
  ["kava", "Mleta kava 500 g", 449, { regularPriceCents: 549, conditions: { spPlusRequired: true, couponRequired: false, note: null } }],
];
const OFFER = (pid: string) => `o-${pid}`;
const HELP_TEXT = "Pomagam ti lahko z izdelki, cenami in akcijami iz katalogov SPAR. Napiši, kaj iščeš, na primer »mleko« ali »kava v akciji«.";

function repository() {
  const catalogs = [catalog(CAT, { validFrom: "2026-10-20", publishedDate: "2026-10-20" })];
  const products = ITEMS.map(([id, name]) => product(id, { name }));
  const offers = ITEMS.map(([id, , cents, over]) => offer(OFFER(id), id, CAT, { priceCents: cents, ...over }));
  const placements = offers.map((o, i) => placement(o.id, CAT, 1 + (i % 4)));
  return new JsonCatalogRepository({ catalogs, products, offers, placements });
}

// ---------------------------------------------------------------- fake model (no network)

type Params = Anthropic.MessageStreamParams;
type Reply = { text?: string; tools?: [string, unknown][] } | { throws: unknown } | { hang: true };
type Step = Reply | ((p: Params) => Reply | Promise<Reply>);

let toolSeq = 0;

function message(r: { text?: string; tools?: [string, unknown][] }): Anthropic.Message {
  const content: unknown[] = [];
  if (r.text) content.push({ type: "text", text: r.text, citations: null });
  for (const [name, input] of r.tools ?? []) content.push({ type: "tool_use", id: `tu${++toolSeq}`, name, input });
  return {
    id: "m",
    type: "message",
    role: "assistant",
    model: "fake",
    content,
    stop_reason: r.tools?.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as unknown as Anthropic.Message;
}

function fake(steps: Step[]) {
  const calls: Params[] = [];
  const client: ModelClient = {
    messages: {
      stream(params) {
        calls.push(structuredClone(params));
        const step = steps.shift();
        if (!step) throw new Error("script exhausted");
        if (typeof step !== "function" && "throws" in step) throw step.throws;
        const final = Promise.resolve(typeof step === "function" ? step(structuredClone(params)) : step).then((r): Promise<Anthropic.Message> | Anthropic.Message => {
          if ("throws" in r) throw r.throws;
          if ("hang" in r) return new Promise<never>(() => {});
          return message(r);
        });
        final.catch(() => undefined);
        const stream = { [Symbol.asyncIterator]: async function* () {}, finalMessage: () => final, abort: () => {} };
        return stream as unknown as ModelStream;
      },
    },
  };
  return { client, calls, left: () => steps.length };
}

/** The JSON tool results of the last call (the tool_result blocks of the last user message). */
function results(p: Params): Record<string, unknown>[] {
  const last = p.messages.at(-1);
  if (!last || typeof last.content === "string") return [];
  return last.content.filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result").map((b) => JSON.parse(b.content as string) as Record<string, unknown>);
}

// ---------------------------------------------------------------- tool inputs

const us = (o: Record<string, unknown>) => ({ evidence: "", goal: "none", goal_summary: "", budget_cents: 0, clear_budget: false, servings: 0, diet_add: [], exclude_terms: [], ...o });
const calc = (kind: string, items: { product_id: string; packs: number }[] = [], o: Record<string, unknown> = {}) => ({ kind, items, budget_cents: 0, persons: 0, needed_amount: 0, needed_unit: "none", ...o });
const op = (kind: string, product_id = "", o: Record<string, unknown> = {}) => ({ op: kind, product_id, replaces_product_id: "", packs: 0, ...o });
const details = (pid: string): [string, unknown] => ["get_product_details", { product_id: pid, include_expired: false }];

// ---------------------------------------------------------------- turn runner

type TurnOut = {
  events: EngineEvent[];
  text: string;
  done: Extract<EngineEvent, { type: "done" }>;
  receipts: ListReceipt[];
  saves: string[];
  offerIds: string[];
};

type World = { store: InMemorySessionStore; repo: JsonCatalogRepository };
const world = (): World => ({ store: new InMemorySessionStore(() => NOW.getTime()), repo: repository() });

function engineFor(w: World, client: ModelClient | null, extra: { timeoutMs?: number } = {}): ChatEngine {
  return createCoreEngine({ client, repository: w.repo, sessionStore: w.store, now: () => NOW.getTime(), sleep: async () => {}, log: () => {}, timeoutMs: extra.timeoutMs ?? 2000 });
}

async function run(engine: ChatEngine, turnId: string, text: string, o: { spPlus?: boolean | null } = {}): Promise<TurnOut> {
  const events: EngineEvent[] = [];
  const input = { userId: "u", conversationId: "c", turnId, text, history: [], spPlus: o.spPlus === undefined ? false : o.spPlus, savedProductIds: [], now: NOW };
  for await (const e of engine.run(input)) events.push(e);
  const done = events.find((e) => e.type === "done") as TurnOut["done"] | undefined;
  if (!done) throw new Error(`no done event: ${JSON.stringify(events.filter((e) => e.type === "error"))}`);
  const text_ = events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("");
  const receipts = events.filter((e) => e.type === "receipt").map((e) => (e as { receipt: ListReceipt }).receipt);
  const saves = events.filter((e) => e.type === "action").map((e) => (e as { action: { productId: string } }).action.productId);
  const offerIds = events.flatMap((e) => (e.type === "block" && (e.block as { type: string }).type === "products" ? (e.block as { offerIds: string[] }).offerIds : []));
  return { events, text: text_, done, receipts, saves, offerIds };
}

/** One turn with its own scripted model; asserts the script was used up. */
async function turn(w: World, turnId: string, text: string, steps: Step[], o: { spPlus?: boolean | null } = {}) {
  const f = fake(steps);
  const out = await run(engineFor(w, f.client), turnId, text, o);
  expect(f.left(), `unused steps in ${turnId}`).toBe(0);
  return { ...out, calls: f.calls };
}

async function state(w: World): Promise<StateV3> {
  return (await w.store.get("u", "c")) as StateV3;
}

function lines(s: SessionState | null, status = "to_buy"): Record<string, number> {
  return Object.fromEntries((s?.basket?.lines ?? []).filter((l) => l.status === status).map((l) => [l.productId, l.packs]));
}

function calcResults(rs: Record<string, unknown>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rs) {
    const data = r.data as { results?: { name: string; cents?: number }[] } | undefined;
    for (const x of data?.results ?? []) if (x.cents !== undefined) out[x.name] = x.cents;
  }
  return out;
}

// ---------------------------------------------------------------- C7: breakfast

describe("C7 breakfast scenario (8 turns)", () => {
  it("ends with the right list, constraints, totals and save requests", async () => {
    const w = world();
    let calcSeen: Record<string, number> = {};

    // 1. goal + first suggestions
    const t1 = await turn(w, "t1", "Rabim nekaj za zajtrk.", [
      { tools: [["update_session", us({ evidence: "za zajtrk", goal: "meal_plan", goal_summary: "zajtrk" })], details("mleko-brez-laktoze"), details("kosmici"), details("kruh-toast"), details("marmelada-jagoda")] },
      (p) => {
        expect(results(p).every((r) => r.ok)).toBe(true);
        return { text: "Za zajtrk so v katalogu mleko, kosmiči, toast in marmelada. ⟦products:mleko-brez-laktoze,kosmici,kruh-toast,marmelada-jagoda⟧" };
      },
    ]);
    expect(t1.done.mode).toBe("live");
    expect(t1.offerIds).toEqual(["mleko-brez-laktoze", "kosmici", "kruh-toast", "marmelada-jagoda"].map(OFFER));
    expect((await state(w)).goal?.kind).toBe("meal_plan");
    expect((await state(w)).referents.shown.map((r) => r.productId)).toEqual(["mleko-brez-laktoze", "kosmici", "kruh-toast", "marmelada-jagoda"]);

    // 2. cheapest, with a price from this turn's tool
    const t2 = await turn(w, "t2", "Kaj je najbolj ugodno?", [
      (p) => {
        const msg = p.messages[0].content as string;
        expect(msg).toContain("1. mleko-brez-laktoze");
        return { tools: ["mleko-brez-laktoze", "kosmici", "kruh-toast", "marmelada-jagoda"].map(details) };
      },
      { text: "Med prikazanimi je najugodnejši Koruzni kosmiči 500 g za 1,49 €. ⟦products:kosmici⟧" },
    ]);
    expect(t2.text).toBe("Med prikazanimi je najugodnejši Koruzni kosmiči 500 g za 1,49 €.");
    expect(t2.done.factIds).toHaveLength(1);

    // 3. diet constraint with quoted evidence
    const t3 = await turn(w, "t3", "Pa da nima laktoze.", [
      { tools: [["update_session", us({ evidence: "da nima laktoze", diet_add: ["lactose_free"] })], details("mleko-brez-laktoze"), details("jogurt-brez-laktoze")] },
      { text: "Brez laktoze sta Mleko brez laktoze 1 l po 1,39 € in Jogurt brez laktoze 150 g po 0,79 €; to sklepam iz imena izdelka. ⟦products:mleko-brez-laktoze,jogurt-brez-laktoze⟧" },
    ]);
    expect(t3.text).toContain("1,39 €");
    expect(t3.text).toContain("0,79 €");
    expect((await state(w)).constraints.diet).toEqual(["lactose_free"]);

    // 4. four persons: list + total
    const t4 = await turn(w, "t4", "Za štiri osebe.", [
      {
        tools: [
          ["update_session", us({ evidence: "Za štiri osebe", servings: 4 })],
          ["list_ops", { ops: [op("add", "mleko-brez-laktoze", { packs: 2 }), op("add", "kruh-toast"), op("add", "marmelada-jagoda"), op("add", "jogurt-brez-laktoze", { packs: 4 })] }],
          ["calculate", calc("total")],
        ],
      },
      (p) => {
        calcSeen = calcResults(results(p));
        return { text: "Za 4 osebe sem na seznam dodal 2 mleka brez laktoze, toast, jagodno marmelado in 4 jogurte. Skupaj: 10,42 €." };
      },
    ]);
    expect(calcSeen.total).toBe(1042);
    expect(t4.text).toContain("Skupaj: 10,42 €.");
    expect(t4.receipts.filter((r) => r.applied)).toHaveLength(4);
    expect((await state(w)).constraints.servings).toBe(4);

    // 5. "already have it" → mark_have
    const t5 = await turn(w, "t5", "Ne, tega že imam doma.", [{ tools: [["list_ops", { ops: [op("mark_have", "kruh-toast")] }]] }, { text: "Toast sem označil, da ga že imaš doma." }]);
    expect(t5.receipts.map((r) => [r.op, r.applied])).toEqual([["mark_have", true]]);
    expect(lines(await state(w), "have_at_home")).toEqual({ "kruh-toast": 1 });

    // 6. cheaper replacement: delta first, then the replace op
    const t6 = await turn(w, "t6", "Namesto tega vzemi nekaj cenejšega.", [
      { tools: [["calculate", calc("delta_if_replace", [{ product_id: "marmelada-jagoda", packs: 0 }, { product_id: "marmelada-marelica", packs: 0 }])]] },
      (p) => {
        calcSeen = calcResults(results(p));
        return { tools: [["list_ops", { ops: [op("replace", "marmelada-marelica", { replaces_product_id: "marmelada-jagoda" })] }]] };
      },
      { text: "Jagodno marmelado sem zamenjal z marelično, ki je cenejša. Skupaj zdaj 7,83 €, kar je 0,60 € manj." },
    ]);
    expect(calcSeen).toMatchObject({ total_before: 843, total_after: 783, delta: -60 });
    expect(t6.text).toContain("7,83 €");
    expect(t6.text).toContain("0,60 €");

    // 7. budget from the user's words, remaining from calculate
    const t7 = await turn(w, "t7", "Koliko mi potem še ostane od 20 evrov?", [
      { tools: [["update_session", us({ evidence: "od 20 evrov", budget_cents: 2000 })], ["calculate", calc("remaining_budget")]] },
      (p) => {
        calcSeen = calcResults(results(p));
        return { text: "Seznam skupaj stane 7,83 €, od 20,00 € vam ostane 12,17 €." };
      },
    ]);
    expect(calcSeen).toMatchObject({ total: 783, remaining: 1217, budget: 2000 });
    expect(t7.text).toBe("Seznam skupaj stane 7,83 €, od 20,00 € vam ostane 12,17 €.");
    expect(t7.done.factIds ?? []).toHaveLength(3); // C3: every amount traced to a fact id

    // 8. save the rest to Moj katalog: requested, never claimed as done
    const t8 = await turn(w, "t8", "Dodaj ostalo v Moj katalog.", [{ text: "Za Moj katalog predlagam ostale izdelke s seznama. ⟦save:mleko-brez-laktoze,marmelada-marelica,jogurt-brez-laktoze⟧" }]);
    expect(t8.saves.sort()).toEqual(["jogurt-brez-laktoze", "marmelada-marelica", "mleko-brez-laktoze"]);
    expect(t8.text).toContain("dodajanje še čaka na potrditev v aplikaciji");

    const s = await state(w);
    expect(lines(s)).toEqual({ "mleko-brez-laktoze": 2, "marmelada-marelica": 1, "jogurt-brez-laktoze": 4 });
    expect(lines(s, "have_at_home")).toEqual({ "kruh-toast": 1 });
    expect(s.constraints).toMatchObject({ budgetCents: 2000, servings: 4, diet: ["lactose_free"] });
    expect(s.schema).toBe(3);
    expect(s.v).toBe(8);
  });
});

// ---------------------------------------------------------------- C7: further scenarios

describe("C7 core scenarios", () => {
  it("undo restores the list before the last change; a second undo is refused", async () => {
    const w = world();
    await turn(w, "t1", "Dodaj maslo in kosmiče.", [{ tools: [["list_ops", { ops: [op("add", "maslo"), op("add", "kosmici")] }]] }, { text: "Maslo in kosmiče sem dodal." }]);
    await turn(w, "t2", "Še kavo.", [{ tools: [["list_ops", { ops: [op("add", "kava")] }]] }, { text: "Kavo sem dodal." }]);
    const t3 = await turn(w, "t3", "Prekliči to.", [{ tools: [["list_ops", { ops: [op("undo")] }]] }, { text: "Zadnjo spremembo sem razveljavil." }]);
    // H2: the model's claim sentence is replaced by the renderer's confirmation (plus the list the receipt returned).
    expect(t3.text).toBe("Zadnjo spremembo sem razveljavil. Na seznamu za nakup: Koruzni kosmiči 500 g (1×), Maslo 250 g (1×).");
    expect(lines(await state(w))).toEqual({ maslo: 1, kosmici: 1 });
    const t4 = await turn(w, "t4", "Še enkrat prekliči.", [{ tools: [["list_ops", { ops: [op("undo")] }]] }, { text: "Ničesar ni več za razveljaviti." }]);
    expect(t4.receipts.map((r) => [r.applied, r.reason])).toEqual([[false, "nothing_to_undo"]]);
    expect(lines(await state(w))).toEqual({ maslo: 1, kosmici: 1 });
  });

  it("a claimed action without an applied receipt triggers one repair call", async () => {
    const w = world();
    const t = await turn(w, "t1", "Izprazni seznam.", [
      { tools: [["list_ops", { ops: [op("clear")] }]] },
      { text: "Seznam sem izpraznil." },
      (p) => {
        expect(p.tool_choice).toEqual({ type: "none" });
        expect(p.messages.at(-1)?.content as string).toContain("action claimed without an applied receipt");
        return { text: "Seznam je že prazen." };
      },
    ]);
    expect(t.text).toBe("Seznam je že prazen.");
    expect(t.receipts.map((r) => r.reason)).toEqual(["empty_list"]);
    expect(t.done.mode).toBe("live");
  });

  it("an unknown product is refused with a receipt and the list stays empty", async () => {
    const w = world();
    const t = await turn(w, "t1", "Dodaj ananas.", [
      { tools: [["list_ops", { ops: [op("add", "ananas-ki-ga-ni")] }]] },
      (p) => {
        const r = results(p)[0] as { data: { receipts: ListReceipt[] } };
        expect(r.data.receipts[0]).toMatchObject({ applied: false, reason: "unknown_product" });
        return { text: "Ananasa ni v priloženih katalogih." };
      },
    ]);
    expect(t.receipts).toHaveLength(1);
    expect(t.receipts[0].applied).toBe(false);
    expect((await state(w)).basket).toBeNull();
  });

  it("an invented amount that survives the repair is dropped; the rest stays", async () => {
    const w = world();
    const t = await turn(w, "t1", "Koliko stane maslo?", [
      { tools: [details("maslo")] },
      { text: "Maslo stane 2,99 €. Skupaj z dostavo pride 3,49 €." },
      { text: "Maslo stane 2,99 €. Dostava je 3,49 €." },
    ]);
    expect(t.text).toBe("Maslo stane 2,99 €.");
    expect(t.done.factIds).toHaveLength(1);
  });

  it("card unknown (spPlus null): calculate returns both sides, both are allowed", async () => {
    const w = world();
    let seen: Record<string, number> = {};
    const t = await turn(
      w,
      "t1",
      "Koliko stane kava?",
      [
        { tools: [["calculate", calc("total", [{ product_id: "kava", packs: 1 }])]] },
        (p) => {
          seen = calcResults(results(p));
          return { text: "S kartico SPAR plus skupaj 4,49 €, brez nje skupaj 5,49 €." };
        },
      ],
      { spPlus: null },
    );
    expect(seen).toMatchObject({ "total:with_card": 449, "total:without_card": 549 });
    expect(t.text).toContain("4,49 €");
    expect(t.text).toContain("5,49 €");
  });

  it("without the card a card price never reaches a total", async () => {
    const w = world();
    let seen: Record<string, number> = {};
    const t = await turn(w, "t1", "Koliko stane kava?", [
      { tools: [["calculate", calc("total", [{ product_id: "kava", packs: 2 }])]] },
      (p) => {
        seen = calcResults(results(p));
        return { text: "Skupaj 10,98 €. S kartico bi bilo 8,98 €." };
      },
      { text: "Skupaj 10,98 €. S kartico bi bilo 8,98 €." },
    ]);
    expect(seen).toEqual({ total: 1098 });
    expect(t.text).toBe("Skupaj 10,98 €.");
  });

  it("update_session without a quote of the current message is refused", async () => {
    const w = world();
    const t = await turn(w, "t1", "Kaj je v akciji?", [
      { tools: [["update_session", us({ evidence: "20 evrov", budget_cents: 2000 })]] },
      (p) => {
        expect(results(p)[0]).toMatchObject({ ok: false, code: "not_permitted" });
        return { text: "Povejte mi, kaj vas zanima." };
      },
    ]);
    expect(t.done.mode).toBe("live");
    expect((await state(w)).constraints.budgetCents).toBeUndefined();
  });

  it("retries a 529 overload and answers live", async () => {
    const w = world();
    const t = await turn(w, "t1", "Živjo", [{ throws: Object.assign(new Error("overloaded"), { status: 529 }) }, { text: "Pozdravljeni! Kaj iščete?" }]);
    expect(t.done.mode).toBe("live");
    expect(t.calls).toHaveLength(2);
  });

  it("a non-retryable error falls back without retrying", async () => {
    const w = world();
    const t = await turn(w, "t1", "Živjo", [{ throws: Object.assign(new Error("bad request"), { status: 400 }) }]);
    expect(t.done.mode).toBe("fallback");
    expect(t.text).toBe(HELP_TEXT);
    expect(t.done.notice).toBe(FALLBACK_NOTICE.unavailable);
  });

  it("a hanging model call times out, is retried, then falls back", async () => {
    const w = world();
    const f = fake([{ hang: true }, { hang: true }, { hang: true }]);
    const t = await run(engineFor(w, f.client, { timeoutMs: 30 }), "t1", "Živjo");
    expect(f.calls).toHaveLength(3);
    expect(t.done.mode).toBe("fallback");
    expect(t.text).toBe(HELP_TEXT);
    expect(t.done.notice).toBe(FALLBACK_NOTICE.timeout);
  });

  it("C6: corrupt stored state resets with one visible notice", async () => {
    const w = world();
    await w.store.put("u", "c", { garbage: true } as unknown as SessionState, null);
    const t = await turn(w, "t1", "Dodaj maslo.", [{ tools: [["list_ops", { ops: [op("add", "maslo")] }]] }, { text: "Maslo sem dodal na seznam." }]);
    // L4: announced once, visibly (first line of the answer); not repeated in the done notice.
    expect(t.done.notice ?? "").not.toContain(CORRUPT_STATE_NOTICE);
    expect(t.text.startsWith(CORRUPT_STATE_NOTICE)).toBe(true);
    expect(t.text.split(CORRUPT_STATE_NOTICE)).toHaveLength(2);
    const s = await state(w);
    expect(s.schema).toBe(3);
    expect(lines(s)).toEqual({ maslo: 1 });
    // the next turn reads a valid state: no notice again
    const t2 = await turn(w, "t2", "Hvala.", [{ text: "Ni za kaj." }]);
    expect(t2.done.notice).toBeUndefined();
  });

  it("L4: a change that would store an invalid state says so honestly (not 'another window') and stores nothing", async () => {
    const w = world();
    // Valid stored state whose next line number (10001) is outside the schema bound: the add yields an invalid state.
    const seeded = { v: 1, goal: null, constraints: {}, referents: { shown: [] }, basket: { lines: [{ n: 10_000, productId: "kava", packs: 1, status: "to_buy" }] }, summary: "", schema: 3, opLog: [], pendingUndo: null, lastReceipts: [] };
    await w.store.put("u", "c", seeded as unknown as SessionState, null);
    const t = await turn(w, "t1", "Dodaj maslo.", [{ tools: [["list_ops", { ops: [op("add", "maslo")] }]] }, { text: "Maslo sem dodal na seznam." }]);
    expect(t.text).toContain(STATE_INVALID_TEXT);
    expect(t.text).not.toContain(COMMIT_FAILED_TEXT);
    expect(t.text).not.toContain("Maslo sem dodal");
    expect(t.saves).toEqual([]);
    const s = await state(w);
    expect(s.v).toBe(1);
    expect(lines(s)).toEqual({ kava: 1 });
  });

  it("a retried turn (same turnId) never applies its ops twice", async () => {
    const w = world();
    const script = (): Step[] => [{ tools: [["list_ops", { ops: [op("add", "maslo", { packs: 2 })] }]] }, { text: "Maslo sem dodal na seznam." }];
    const a = await turn(w, "t1", "Dodaj dve masli.", script());
    const b = await turn(w, "t1", "Dodaj dve masli.", script());
    expect(lines(await state(w))).toEqual({ maslo: 2 });
    expect(b.receipts).toEqual(a.receipts);
  });

  it("no model configured: a greeting gets the help text and the limited-mode notice, no search", async () => {
    const w = world();
    const t = await run(engineFor(w, null), "t1", "Živjo");
    expect(t.done.mode).toBe("fallback");
    expect(t.done.notice).toBe(FALLBACK_NOTICE.not_configured);
    expect(t.text).toBe(HELP_TEXT);
    expect(t.events.filter((e) => e.type === "tool")).toHaveLength(0);
    expect(t.offerIds).toEqual([]);
  });
});

// ---------------------------------------------------------------- degraded mode: no model answer → catalog search

describe("core degraded mode (no model answer)", () => {
  const tools = (t: TurnOut) => t.events.filter((e) => e.type === "tool").map((e) => (e as { name: string }).name);

  it("no model: a product query is answered from the catalog with cards and a grounded price", async () => {
    const w = world();
    const t = await run(engineFor(w, null), "t1", "maslo");
    expect(t.done.mode).toBe("fallback");
    expect(t.done.notice).toBe(FALLBACK_NOTICE.not_configured);
    expect(tools(t)).toEqual(["search_products"]);
    expect(t.offerIds).toEqual([OFFER("maslo")]);
    expect(t.text).toContain("2,99 €");
    expect(t.done.contextProductIds).toEqual(["maslo"]);
    expect(t.done.factIds?.length).toBeGreaterThan(0);
    expect(t.receipts).toEqual([]);
    const s = await state(w);
    expect(s.referents.shown).toMatchObject([{ ordinal: 1, productId: "maslo", offerId: OFFER("maslo") }]);
    expect(s.basket?.lines ?? []).toEqual([]);
  });

  it("no model: several matches are listed and none is put on the list", async () => {
    const w = world();
    const t = await run(engineFor(w, null), "t1", "marmelada");
    expect([...t.offerIds].sort()).toEqual([OFFER("marmelada-jagoda"), OFFER("marmelada-marelica")]);
    expect(t.text).not.toMatch(/dodal|shranil|odstranil|zamenjal/i);
    expect(lines(await state(w))).toEqual({});
  });

  it("no model: a product that is not in the catalogs is said to be absent, with no card", async () => {
    const w = world();
    const t = await run(engineFor(w, null), "t1", "kaviar");
    expect(t.offerIds).toEqual([]);
    expect(t.text).toMatch(/ni na voljo|nisem našel/);
    expect(t.text).not.toMatch(/SPAR ne prodaja/i);
    expect(t.done.notice).toBe(FALLBACK_NOTICE.not_configured);
  });

  it("a model error before any tool call falls back to the catalog search", async () => {
    const w = world();
    const t = await turn(w, "t1", "maslo", [{ throws: Object.assign(new Error("bad request"), { status: 400 }) }]);
    expect(t.done.mode).toBe("fallback");
    expect(t.done.notice).toBe(FALLBACK_NOTICE.unavailable);
    expect(t.offerIds).toEqual([OFFER("maslo")]);
    expect(t.text).toContain("2,99 €");
  });

  it("a model error after an applied list change keeps the receipt wording and adds the notice", async () => {
    const w = world();
    const t = await turn(w, "t1", "Dodaj maslo.", [{ tools: [["list_ops", { ops: [op("add", "maslo")] }]] }, { throws: Object.assign(new Error("bad request"), { status: 400 }) }]);
    expect(t.done.mode).toBe("fallback");
    expect(t.done.notice).toBe(FALLBACK_NOTICE.unavailable);
    expect(tools(t)).toEqual(["list_ops"]);
    expect(t.receipts.filter((r) => r.applied)).toHaveLength(1);
    expect(lines(await state(w))).toEqual({ maslo: 1 });
    expect(t.text).toContain("Maslo");
    expect(t.text).not.toContain(LIST_UNCHANGED_TEXT);
  });

  it("the stored diet constraint is carried into the degraded search", async () => {
    const w = world();
    await turn(w, "t1", "Brez laktoze, prosim.", [{ tools: [["update_session", us({ evidence: "Brez laktoze", diet_add: ["lactose_free"] })]] }, { text: "Velja, upošteval bom." }]);
    expect((await state(w)).constraints.diet).toEqual(["lactose_free"]);
    const t = await run(engineFor(w, null), "t2", "mleko");
    expect(t.offerIds).toEqual([OFFER("mleko-brez-laktoze")]);
  });

  it("R6-09: a degraded text the validator rejects is replaced by the receipts-only render; the cards stay", async () => {
    const w = world();
    degradedPoison.on = true;
    try {
      const t = await run(engineFor(w, null), "t1", "maslo");
      expect(t.done.mode).toBe("fallback");
      expect(t.text).not.toContain("9,99");
      expect(t.text).toBe("V priloženih katalogih sem našel te izdelke:");
      expect(t.offerIds).toEqual([OFFER("maslo")]);
    } finally {
      degradedPoison.on = false;
    }
  });

  it("with a list in the session the degraded answer says the list is unchanged and changes nothing", async () => {
    const w = world();
    await turn(w, "t1", "Dodaj maslo.", [{ tools: [["list_ops", { ops: [op("add", "maslo")] }]] }, { text: "Maslo sem dodal na seznam." }]);
    const before = lines(await state(w));
    const t = await run(engineFor(w, null), "t2", "Dodaj še kavo");
    expect(t.text).toContain(LIST_UNCHANGED_TEXT);
    expect(t.receipts).toEqual([]);
    expect(t.text).not.toMatch(/sem dodal|dodano/i);
    expect(lines(await state(w))).toEqual(before);
  });
});

// ---------------------------------------------------------------- C5: CAS interleave

describe("C5 two engines on one store", () => {
  it("10 interleaved turns lose no update", async () => {
    const w = world();
    for (let i = 0; i < 10; i++) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const atGate = new Promise<void>((r) => (reached = r));
      const fa = fake([
        { tools: [["list_ops", { ops: [op("add", "maslo")] }]] },
        async () => {
          reached();
          await gate;
          return { text: "Maslo sem dodal na seznam." };
        },
      ]);
      const fb = fake([{ tools: [["list_ops", { ops: [op("add", "kosmici")] }]] }, { text: "Kosmiče sem dodal na seznam." }]);
      const pa = run(engineFor(w, fa.client), `a${i}`, "Dodaj maslo.");
      await atGate;
      const rb = await run(engineFor(w, fb.client), `b${i}`, "Dodaj kosmiče.");
      release();
      const ra = await pa;
      expect(rb.receipts[0].applied).toBe(true);
      expect(ra.receipts[0].applied).toBe(true);
      expect(ra.text).not.toBe(COMMIT_FAILED_TEXT);
      expect(ra.text).toContain("Na seznam sem dodal: Maslo 250 g (1×).");
    }
    const s = await state(w);
    expect(lines(s)).toEqual({ maslo: 10, kosmici: 10 });
    expect(s.v).toBe(20);
  });
});
