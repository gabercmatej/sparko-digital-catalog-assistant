import { describe, expect, it } from "vitest";
import type { EngineEvent, ToolContext, ToolDefinition } from "@/lib/assistant/v2/contracts";
import type { MessageBlock as MessageBlockLike } from "@/lib/types";
import { compareParts, createV2Engine } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { StreamGate, type GateOutput } from "@/lib/assistant/v2/stream";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { factProvenance } from "@/lib/assistant/v2/validator";
import { formatPrice, getProduct } from "@/lib/catalog";

// Round 6: provenance, headings, basket lines, missing variants, search fixes, cheaper / larger / compare follow-ups.
// Offline: catalog fixtures only, no model (client: null → deterministic composed answers), no network.

const OCT30 = "2026-10-30";
const NOW = new Date("2026-10-30T10:00:00+01:00");
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426";
const MILK_OFFER = `offer-${MILK}`;
const PERSIL = "persil-perilo-za-pranje-4326";

const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: OCT30, spPlus: false, savedProductIds: [] };
const tools = createCatalogTools() as ToolDefinition[];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(name: string, input: Record<string, unknown>): Promise<any> {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  const p = t.parse(input);
  if (!p.ok) throw new Error(p.message);
  return t.run(p.value, ctx);
}
const names = (rows: { name: string }[]) => rows.map((r) => r.name.toLowerCase());

type Turn = { text: string; blocks: MessageBlockLike[]; ctx: string[]; tools: string[] };
function chat() {
  const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
  const history: { role: "user" | "assistant"; text: string }[] = [];
  let n = 0;
  return async (user: string): Promise<Turn> => {
    const t: Turn = { text: "", blocks: [], ctx: [], tools: [] };
    const input = { userId: "u", conversationId: "c", turnId: `t${n++}`, text: user, history: [...history], spPlus: true, savedProductIds: [], now: NOW };
    for await (const ev of engine.run(input) as AsyncIterable<EngineEvent>) {
      if (ev.type === "text_delta") t.text += ev.text;
      else if (ev.type === "block") t.blocks.push(ev.block);
      else if (ev.type === "tool") t.tools.push(ev.name);
      else if (ev.type === "done") t.ctx = ev.contextProductIds;
    }
    history.push({ role: "user", text: user }, { role: "assistant", text: t.text });
    return t;
  };
}

describe("round 6 / 1: fact provenance", () => {
  it("a quoted price belongs to the product named in the sentence", () => {
    const l = new TurnLedger(OCT30);
    l.addResult({ facts: [{ kind: "price", productId: MILK, offerId: MILK_OFFER, cents: 119, label: "price" }], productIds: [MILK], offerIds: [MILK_OFFER] });
    expect(factProvenance("Sveže mleko stane 1,19 €.", l)).toEqual({ productIds: [MILK], recipeIds: [] });
    expect(factProvenance("Lep dan.", l)).toEqual({ productIds: [], recipeIds: [] });
  });

  it("a recipe total belongs to the recipe", async () => {
    const r = await call("find_recipes", { query: "kaj za kosilo", max_total_cents: 0 });
    expect(r.ok).toBe(true);
    const recipe = r.data.recipes[0];
    const l = new TurnLedger(OCT30);
    l.addResult(r);
    const p = factProvenance(`${recipe.title} te stane ${formatPrice(recipe.total_cents)}.`, l);
    expect(p.recipeIds).toContain(recipe.recipe_id);
  });

  it("an expiry date with the product's name belongs to that (expired) product", () => {
    const l = new TurnLedger(OCT30);
    l.addFacts([{ kind: "date", ref: `offer-${PERSIL}`, iso: "2026-10-27", label: "valid_to" }]);
    const p = factProvenance(`Ponudba za ${getProduct(PERSIL)!.name} je veljala do 27. oktobra 2026.`, l);
    expect(p.productIds).toEqual([PERSIL]);
  });
});

describe("round 6 / 2: no heading without its list", () => {
  it("StreamGate holds a heading until a list follows, and drops it when none does", () => {
    const l = new TurnLedger(OCT30);
    const offer = `offer-${MILK}`;
    l.addResult({ facts: [{ kind: "price", productId: MILK, offerId: offer, cents: 119, label: "price" }], productIds: [MILK], offerIds: [offer] });

    const ok = new StreamGate(l);
    const out: GateOutput[] = [];
    out.push(...ok.push("V akciji je:\n").out);
    expect(ok.released).toBe("");
    out.push(...ok.push(`⟦products:${offer}|card⟧ Sveže mleko stane 1,19 €.`).out, ...ok.end().out);
    expect(ok.released).toContain("V akciji je:");
    expect(ok.blocks).toHaveLength(1);

    const bare = new StreamGate(new TurnLedger(OCT30));
    bare.push("Lahko skuhaš tole:");
    const end = bare.end();
    expect(end.violation).toBeUndefined();
    expect(bare.released).toBe("");
    expect(bare.dropped.some((d) => d.includes("heading without list"))).toBe(true);
  });

  it("'kaj lahko skuham s piščancem' leads with chicken offers, not a recipe without chicken", async () => {
    const t = await chat()("kaj lahko skuham s piscancem?");
    const first = t.ctx.slice(0, 2).map((id) => getProduct(id)?.name.toLowerCase() ?? "");
    expect(first.every((n) => /pisc|pišč/.test(n))).toBe(true);
    expect(t.text).not.toMatch(/:\s*$/);
  });
});

describe("round 6 / 3: basket totals list every line", () => {
  it("one line per item with count × price = line, then the total", async () => {
    const t = await chat()("2x mleko in 1 jogurt, koliko je skupaj?");
    expect(t.tools).toContain("price_basket");
    const lines = t.text.split("\n");
    expect(lines.filter((x) => /^- \d+x .+ \(\d+,\d{2} €\) = \d+,\d{2} €(?: \(s SPAR plus kartico\))?$/.test(x))).toHaveLength(2);
    expect(lines[lines.length - 1]).toMatch(/^Skupaj: \d+,\d{2} €\.$/);
    expect(t.text).toContain("2x Sveže mleko");
  });
});

describe("round 6 / 4 + 6: missing variants and search fixes", () => {
  it("Coca Cola Zero: no Original card, the answer says it is not available", async () => {
    const d = await call("search_products", { query: "Coca Cola Zero" });
    expect(d.ok && d.data.results).toEqual([]);
    const t = await chat()("Coca Cola Zero");
    expect(t.text).toMatch(/ni v trenutnih katalogih, ki jih imam/);
    expect(t.blocks).toEqual([]);
    expect(t.ctx.some((id) => /original/.test(id))).toBe(false);
  });

  it("pivo: beers (Heineken, Tuborg), never Pivka meat", async () => {
    const d = await call("search_products", { query: "pivo", limit: 20 });
    const n = names(d.data.results);
    expect(n.some((x) => x.includes("heineken"))).toBe(true);
    expect(n.some((x) => x.includes("tuborg"))).toBe(true);
    expect(d.data.results.some((r: { product_id: string }) => /pivka/.test(r.product_id))).toBe(false);
  });

  it("persil: only Persil products, else the expired path", async () => {
    const d = await call("search_products", { query: "persil" });
    if (d.ok) expect(names(d.data.results).every((x) => x.includes("persil"))).toBe(true);
    const t = await chat()("persil");
    expect(t.text).toMatch(/potekla/);
    expect(t.ctx).toEqual([PERSIL]);
  });

  it("banane: no cake, said to be unavailable", async () => {
    const d = await call("search_products", { query: "banane" });
    if (d.ok) expect(names(d.data.results).some((x) => x.includes("tort"))).toBe(false);
    const t = await chat()("banane");
    expect(t.text).toMatch(/ni v trenutnih katalogih, ki jih imam/);
  });
});

describe("round 6 / 7: compare, larger pack, nothing cheaper", () => {
  it("compareParts splits the named products", () => {
    expect(compareParts("primerjaj piscancji file in piscanec natur")).toEqual(["piscancji file", "piscanec natur"]);
    expect(compareParts("perwoll ali weisser riese, kaj je ceneje?")).toEqual(["perwoll", "weisser riese"]);
    expect(compareParts("pokazi mi jogurt")).toBeNull();
  });

  it("Perwoll vs Weisser Riese: both prices with per-litre prices, per-litre winner named", async () => {
    const t = await chat()("Perwoll ali Weisser Riese, kaj je ceneje?");
    expect(t.tools).toContain("compare_products");
    expect(t.text).toContain("15,99 € (5,33 €/l)");
    expect(t.text).toContain("12,49 € (5,55 €/l)");
    expect(t.text).toMatch(/Na liter je cenejši Detergent Perwoll/);
    expect(t.text).toMatch(/na liter\./);
  });

  it("'večje pakiranje' after jogurt: the 1 kg jogurts, not Oki Doki", async () => {
    for (const first of ["jogurt", "oki doki jogurt"]) {
      const say = chat();
      await say(first);
      const t = await say("Ne, mislil sem večje pakiranje");
      expect(t.ctx).toContain("navadni-jogurt-mu-pet-1kg-4426");
      expect(t.ctx.some((id) => id.includes("oki-doki"))).toBe(false);
      expect(t.ctx.every((id) => /1kg/.test(id))).toBe(true);
    }
  });

  it("nothing cheaper: said so, closest options shown (not 'ni na voljo')", async () => {
    const say = chat();
    await say("kislo mleko");
    const t = await say("a je kaj cenejsega");
    expect(t.text).toMatch(/^Cenejše možnosti od Kislo mleko .* trenutno ni v akciji; najbližje po ceni so:/);
    expect(t.text).not.toMatch(/ni na voljo/);
    expect(t.ctx.length).toBeGreaterThan(0);
    expect(t.ctx.some((id) => id.startsWith("kislo-mleko"))).toBe(false);
  });
});
