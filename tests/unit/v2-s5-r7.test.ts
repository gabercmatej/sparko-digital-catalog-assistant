import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { EngineEvent, ToolContext, ToolDefinition, ToolOk, ToolResult } from "@/lib/assistant/v2/contracts";
import { createV2Engine, type V2TurnTrace } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { addOverBudgetDifference } from "@/lib/assistant/v2/perPersonGate";
import { statedPersons, withStatedServings } from "@/lib/assistant/v2/servingsGate";
import { applySessionUpdate } from "@/lib/assistant/v2/sessionTool";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { dietNoneHint, emptyState } from "@/lib/assistant/v2/state";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { validateSentence } from "@/lib/assistant/v2/validator";
import { getCatalogRepository } from "@/lib/catalog/repository";

// Round 7. R7-1 (r2 g-zajtrk-budget~colloq t0): »zajtrk za 5 jurjev« was read as five persons (servings 5, the recipe
// scaled ×3 to 19,71 €, »Za pet oseb …«). Money is the budget; servings only from a number of people the user stated.
// R7-2 (r3 ~embed t0): »stane 6,57 €, torej 1,57 € več od proračuna« had no fact. R7-3 (o-mleko-chain~typo t2): »Pa
// bres laktoze?« was answered per shown product with a search offered instead of the catalog-wide »ni«.

const ASOF = "2026-12-04";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };
const tools = createCatalogTools(getCatalogRepository());
const T = (n: string): ToolDefinition => {
  const t = tools.find((x) => x.name === n);
  if (!t) throw new Error(`no tool ${n}`);
  return t;
};
const ZAJTRK = "zajtrk-jogurt-maline-musli"; // 6,57 € (its own servings), the over-budget breakfast at 5 €

async function recipes(input: Record<string, unknown>): Promise<ToolOk<unknown>> {
  const t = T("find_recipes");
  const p = t.parse(input);
  if (!p.ok) throw new Error(p.message);
  const r = (await t.run(p.value, ctx)) as ToolResult<unknown>;
  if (!r.ok) throw new Error(r.message);
  return r;
}

describe("R7-1 statedPersons: money is never a number of people", () => {
  it.each(["zajtrk za 5 jurjev", "Zajtrk za pet jurjev", "kaj za zajtrk do 10 €", "imam 20 evrov za kosilo", "večerja za 5 €", "kosilo za 12 eur", "kaj lahko kupim za 15,50 €", "zajtrk do 5"])("%j → []", (t) => {
    expect(statedPersons(t)).toEqual([]);
  });
  it.each([
    ["kosilo za 4 osebe", [4]],
    ["večerja za 4", [4]],
    ["kosilo za 4 do 15 €", [4]],
    ["večerja za štiri, prosim", [4]],
    ["nas bo 6", [6]],
    ["štiričlanska družina, kaj za kosilo?", [4]],
    ["kosilo za dve osebi", [2]],
    ["za 3 ljudi do 20 €", [3]],
    ["zajtrk zame do 5 €", [1]],
  ] as [string, number[]][])("%j → %j", (t, n) => {
    expect(statedPersons(t)).toEqual(n);
  });
});

describe("R7-1 withStatedServings: a model-supplied servings the user did not state is dropped", () => {
  const captured: unknown[] = [];
  const fake: ToolDefinition = { ...T("find_recipes"), run: async (v: unknown) => (captured.push(v), { ok: true, data: null, facts: [], productIds: [], offerIds: [] }) as never };
  it("»zajtrk za 5 jurjev«: servings 5 → 0 (the recipe's own)", async () => {
    captured.length = 0;
    const guarded = withStatedServings(fake, () => statedPersons("zajtrk za 5 jurjev"));
    await guarded.run({ query: "zajtrk", servings: 5, max_total_cents: 500 }, ctx);
    expect(captured[0]).toEqual({ query: "zajtrk", servings: 0, max_total_cents: 500 });
  });
  it("»kosilo za 4 osebe«: servings 4 kept; 0 untouched; other tools unchanged", async () => {
    captured.length = 0;
    const guarded = withStatedServings(fake, () => statedPersons("kosilo za 4 osebe"));
    await guarded.run({ query: "kosilo", servings: 4, max_total_cents: 0 }, ctx);
    await guarded.run({ query: "kosilo", servings: 0, max_total_cents: 0 }, ctx);
    expect(captured).toEqual([{ query: "kosilo", servings: 4, max_total_cents: 0 }, { query: "kosilo", servings: 0, max_total_cents: 0 }]);
    const search = T("search_products");
    expect(withStatedServings(search, () => [])).toBe(search);
  });
  it("real tool: servings 5 from »za 5 jurjev« no longer scales the recipe ×3", async () => {
    const guarded = withStatedServings(T("find_recipes"), () => statedPersons("zajtrk za 5 jurjev"));
    const p = T("find_recipes").parse({ query: "zajtrk", servings: 5, max_total_cents: 500 });
    if (!p.ok) throw new Error(p.message);
    const r = (await guarded.run(p.value, ctx)) as ToolResult<unknown>;
    if (!r.ok) throw new Error(r.message);
    const totals = r.facts.filter((f) => f.kind === "total").map((f) => (f as { cents: number }).cents);
    expect(totals).not.toContain(1971);
    expect(totals).toContain(657);
  });
});

describe("R7-1 applySessionUpdate: servings only when allowed", () => {
  const input = {
    clear: null, goal_kind: null, goal_summary: null, budget_eur: null, servings: 5, diet: null, exclude_terms: null,
    exclude_product_ids: null, prefer_larger_pack: null, banner: null, focus_ordinal: null, focus_product_id: null, summary: null,
  } as never;
  it("rejected when the user stated no persons; kept otherwise", () => {
    const s = emptyState();
    const no = applySessionUpdate(s, input, undefined, (n) => statedPersons("zajtrk za 5 jurjev").includes(n));
    expect(no.state.constraints.servings).toBeUndefined();
    const yes = applySessionUpdate(s, input, undefined, (n) => statedPersons("zajtrk za 5 oseb").includes(n));
    expect(yes.state.constraints.servings).toBe(5);
  });
});

describe("R7-1 ledger + validator: »za pet oseb« needs a number of people", () => {
  it("a count word before money is not a count", () => {
    const l = new TurnLedger(ASOF);
    l.addUserText("Zajtrk za pet jurjev?");
    expect(l.statedCounts()).not.toContain(5);
    const m = new TurnLedger(ASOF);
    m.addUserText("Zajtrk za pet oseb?");
    expect(m.statedCounts()).toContain(5);
  });

  it("blocks »Za pet oseb …« when only a budget was stated; allows it when the user stated five persons", async () => {
    const r = await recipes({ query: "zajtrk", servings: 0, max_total_cents: 500 });
    const sentence = "Za pet oseb zajtrk z jogurtom stane 6,57 €.";
    const money = new TurnLedger(ASOF);
    money.addUserText("zajtrk za 5 jurjev");
    money.addResult(r);
    expect(validateSentence(sentence, money).filter((v) => v.kind === "persons")).toHaveLength(1);
    const people = new TurnLedger(ASOF);
    people.addUserText("zajtrk za 5 oseb");
    people.addResult(r);
    expect(validateSentence(sentence, people).filter((v) => v.kind === "persons")).toEqual([]);
    // One person needs no source ("za eno osebo"), nor a count the session holds.
    expect(validateSentence("Za eno osebo zajtrk z jogurtom stane 6,57 €.", money).filter((v) => v.kind === "persons")).toEqual([]);
  });
});

describe("R7-2 addOverBudgetDifference: the excess over the budget is a fact", () => {
  it("6,57 € at a 5,00 € budget → over_by_cents 157 and a difference fact; input not mutated", async () => {
    const raw = await recipes({ query: "zajtrk za 5 jurjev", servings: 0, max_total_cents: 500 });
    const before = JSON.stringify(raw);
    const r = addOverBudgetDifference("find_recipes", raw);
    expect(JSON.stringify(raw)).toBe(before);
    const over = (r.data as { over_budget: { recipe_id: string; total_cents: number; over_by_cents?: number }[] }).over_budget;
    expect(over.find((o) => o.recipe_id === ZAJTRK)).toMatchObject({ total_cents: 657, over_by_cents: 157 });
    expect(r.facts).toContainEqual({ kind: "total", ref: ZAJTRK, cents: 157, label: "difference" });
    expect(addOverBudgetDifference("search_products", raw)).toBe(raw);
  });

  it("the validator accepts the right difference and still blocks a wrong one", async () => {
    const raw = await recipes({ query: "zajtrk za 5 jurjev", servings: 0, max_total_cents: 500 });
    const money = (l: TurnLedger, s: string) => validateSentence(s, l).filter((v) => v.kind !== "persons");
    const fixed = new TurnLedger(ASOF);
    fixed.addResult(addOverBudgetDifference("find_recipes", raw));
    expect(money(fixed, "Prekorači ga za 1,57 €.")).toEqual([]);
    expect(money(fixed, "Zajtrk stane 6,57 €, torej 1,57 € več od proračuna.")).toEqual([]);
    expect(money(fixed, "Prekorači ga za 1,75 €.").length).toBeGreaterThan(0);
    expect(money(fixed, "Zajtrk stane 6,57 €, torej 1,75 € več od proračuna.").length).toBeGreaterThan(0);
  });

  it("no budget or nothing over it → unchanged", async () => {
    const r = await recipes({ query: "zajtrk", servings: 0, max_total_cents: 0 });
    expect(addOverBudgetDifference("find_recipes", r)).toBe(r);
  });
});

// ---------------------------------------------------------------- R7-3: engine with a scripted model (no network)

function scripted(texts: string[], requests: unknown[]): ModelClient {
  return {
    messages: {
      stream(params: unknown) {
        requests.push(params);
        const text = texts.shift() ?? "";
        const usage = { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        const content = text ? [{ type: "text", text, citations: null }] : [];
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: "end_turn", stop_sequence: null, usage } as unknown as Anthropic.Message;
        async function* events(): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
          yield { type: "message_start", message: { ...message, content: [] } } as unknown as Anthropic.RawMessageStreamEvent;
          if (text) {
            yield { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } } as unknown as Anthropic.RawMessageStreamEvent;
            yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as Anthropic.RawMessageStreamEvent;
            yield { type: "content_block_stop", index: 0 } as Anthropic.RawMessageStreamEvent;
          }
          yield { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } } as unknown as Anthropic.RawMessageStreamEvent;
        }
        const stream: ModelStream = { [Symbol.asyncIterator]: () => events(), finalMessage: async () => message, abort: () => {} };
        return stream;
      },
    },
  };
}

describe("R7-3 engine: a diet added in a follow-up is searched first; none → the catalog-wide hint", () => {
  it("»Pa bres laktoze?« after milk: the prefetch searches with lactose_free and the model is told none exist", async () => {
    const requests: unknown[] = [];
    const traces: V2TurnTrace[] = [];
    const store = new InMemorySessionStore();
    const client = scripted(["Mleko je v ponudbi.", "V katalogu ni mleka brez laktoze."], requests);
    const engine = createV2Engine({ client, sessionStore: store, log: () => {}, onTrace: (t) => traces.push(t) });
    const now = new Date("2026-12-04T10:00:00+01:00");
    const history: { role: "user" | "assistant"; text: string }[] = [];
    for (const text of ["Kolko stane mlekko?", "Pa bres laktoze?"]) {
      let answer = "";
      for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: `t${history.length / 2}`, text, history: [...history], spPlus: true, savedProductIds: [], now }) as AsyncIterable<EngineEvent>) {
        if (ev.type === "text_delta") answer += ev.text;
      }
      history.push({ role: "user", text }, { role: "assistant", text: answer });
    }
    const pre = traces[1].toolInputs[0];
    expect(pre.name).toBe("search_products");
    expect((pre.input as { diet: string[] }).diet).toEqual(["lactose_free"]);
    expect(JSON.stringify(requests[requests.length - 1])).toContain(JSON.stringify(dietNoneHint(["lactose_free"])).slice(1, -1));
    // The first turn adds no diet: no such hint there.
    expect(JSON.stringify(requests[0])).not.toContain("je že izvedeno po vseh ponudbah");
  });

  it("the hint asks for the catalog-wide answer, one line of alternatives, no re-listed prices, no offered search", () => {
    const h = dietNoneHint(["lactose_free"]);
    expect(h).toMatch(/brez laktoze/);
    expect(h).toMatch(/za cel katalog/);
    expect(h).toMatch(/v eni vrstici/);
    expect(h).toMatch(/cen, ki so že bile povedane, ne ponavljaj/);
    expect(h).toMatch(/Ne ponujaj iskanja/);
  });
});
