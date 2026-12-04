import { describe, expect, it } from "vitest";
import type { EngineEvent, SessionState, ToolDefinition } from "@/lib/assistant/v2/contracts";
import { createV2Engine, withSessionCap } from "@/lib/assistant/v2/engine";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { applyFollowUp, emptyState, interpretFollowUp } from "@/lib/assistant/v2/state";
import { StreamGate, type GateOutput } from "@/lib/assistant/v2/stream";
import { validateText } from "@/lib/assistant/v2/validator";
import type { MessageBlock } from "@/lib/types";

// R5-2: a price cap the user set in this conversation (»naj bo do 2 evra«) stays in force for follow-ups on the same
// topic. o-mleko t4 showed »Smetana za kuhanje Mu Cuisine« at 2,59 € after »Naj bo do 2 evra.«.

const OCT30 = "2026-10-30T10:00:00+01:00";
const MU = "smetana-za-kuhanje-mu-cuisine-500ml-4426"; // 2,59 € on 2026-10-30
const MILK = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 €
const UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 €

function ledger(cap: number | null): TurnLedger {
  const l = new TurnLedger("2026-10-30");
  const items: [string, number][] = [[MU, 259], [MILK, 119], [UHT, 99]];
  l.addResult({
    facts: items.map(([id, cents]) => ({ kind: "price" as const, productId: id, offerId: `offer-${id}`, cents, label: "price" as const })),
    productIds: items.map(([id]) => id),
    offerIds: items.map(([id]) => `offer-${id}`),
  });
  if (cap !== null) l.setDisplayPolicy({ budgetCents: cap });
  return l;
}

const texts = (out: GateOutput[]) => out.map((o) => (o.type === "text" ? o.text : "")).join("");
function feed(gate: StreamGate, s: string, size = 5): string {
  const out: GateOutput[] = [];
  for (let i = 0; i < s.length; i += size) out.push(...gate.push(s.slice(i, i + size)).out);
  out.push(...gate.end().out);
  return texts(out);
}

describe("R5-2 ledger: the carried cap", () => {
  it("an offer above the cap is not displayable and its product is over budget", () => {
    const l = ledger(200);
    expect(l.budgetCapCents).toBe(200);
    expect(l.displayable(MU, `offer-${MU}`)).toBe(false);
    expect(l.overBudget(MU)).toBe(true);
    expect(l.displayable(MILK, `offer-${MILK}`)).toBe(true);
    expect(l.overBudget(MILK)).toBe(false);
  });

  it("no cap: nothing is over budget; a cleared cap lifts it", () => {
    expect(ledger(null).overBudget(MU)).toBe(false);
    const l = ledger(200);
    l.setDisplayPolicy({ budgetCents: null });
    expect(l.budgetCapCents).toBeNull();
    expect(l.displayable(MU, `offer-${MU}`)).toBe(true);
  });
});

describe("R5-2 validator: an over-cap product is never presented as within the budget", () => {
  const reasons = (t: string, l: TurnLedger) => validateText(t, l).map((v) => v.reason);

  it("o-mleko t4: »Smetana za kuhanje Mu Cuisine 2,59 €« under a 2 € cap is a violation", () => {
    expect(reasons("Smetana za kuhanje Mu Cuisine stane 2,59 €.", ledger(200))).toContain("izdelek presega proračun");
    expect(reasons("Podobno je še Smetana za kuhanje Mu Cuisine (2,59 €).", ledger(200))).toContain("izdelek presega proračun");
  });

  it("saying it exceeds the budget is fine", () => {
    expect(reasons("Smetana za kuhanje Mu Cuisine stane 2,59 €, kar presega tvoj proračun.", ledger(200))).not.toContain("izdelek presega proračun");
  });

  it("a product under the cap, and the same sentence with no cap, pass", () => {
    expect(reasons("Sveže mleko SPAR stane 1,19 €.", ledger(200))).toEqual([]);
    expect(reasons("Smetana za kuhanje Mu Cuisine stane 2,59 €.", ledger(null))).toEqual([]);
  });
});

describe("R5-2 stream: a list line above the cap is left out", () => {
  it("drops the Mu Cuisine line, keeps the others and closes up the numbers", () => {
    const text = "Do 2 € imam:\n1. Sveže mleko SPAR (1,19 €)\n2. Smetana za kuhanje Mu Cuisine (2,59 €)\n3. Trajno Pomursko mleko (0,99 €)\n";
    const g = new StreamGate(ledger(200), { drop: true });
    const shown = feed(g, text);
    expect(shown).not.toContain("Mu Cuisine");
    expect(shown).not.toContain("2,59");
    expect(shown).toContain("Sveže mleko SPAR (1,19 €)");
    expect(shown).toContain("2. Trajno Pomursko mleko (0,99 €)");
    expect(g.dropped.some((d) => d.includes("Mu Cuisine") && d.includes("over the budget"))).toBe(true);
  });

  it("a line that says the product exceeds the budget stays", () => {
    const text = "- Smetana za kuhanje Mu Cuisine (2,59 €) presega tvoj proračun.\n";
    const shown = feed(new StreamGate(ledger(200), { drop: true }), text);
    expect(shown).toContain("Mu Cuisine");
  });

  it("without a cap the line stays", () => {
    const text = "1. Smetana za kuhanje Mu Cuisine (2,59 €)\n2. Sveže mleko SPAR (1,19 €)\n";
    expect(feed(new StreamGate(ledger(null), { drop: true }), text)).toContain("Mu Cuisine");
  });
});

describe("R5-2 state: the cap carries, a new topic or a lift clears it", () => {
  function step(state: SessionState, text: string): SessionState {
    return applyFollowUp(state, interpretFollowUp(text, state));
  }
  function capped(): SessionState {
    let s = emptyState();
    s = { ...s, referents: { ...s.referents, lastQuery: "smetana za kuhanje" } };
    return step(s, "Naj bo do 2 evra.");
  }

  it("»Naj bo do 2 evra.« sets 200 cents and »Pokaži še podobne izdelke.« keeps it", () => {
    const s = capped();
    expect(s.constraints.budgetCents).toBe(200);
    expect(step(s, "Pokaži še podobne izdelke.").constraints.budgetCents).toBe(200);
    expect(step(s, "Pokaži še.").constraints.budgetCents).toBe(200);
  });

  it("a new topic clears it", () => {
    expect(step(capped(), "Kakšne so akcije za pralni prašek?").constraints.budgetCents).toBeUndefined();
  });

  it.each(["Cena ni pomembna.", "Ne glede na ceno.", "Lahko je tudi dražje.", "Pozabi na proračun.", "Brez cenovne omejitve."])("»%s« lifts it", (t) => {
    expect(step(capped(), t).constraints.budgetCents).toBeUndefined();
  });

  it("»Lahko več?« is not a lift", () => {
    expect(interpretFollowUp("Lahko več?", capped()).liftBudget).toBeFalsy();
  });
});

describe("R5-2 withSessionCap", () => {
  function spy(): { tool: ToolDefinition; inputs: unknown[] } {
    const inputs: unknown[] = [];
    const tool = { name: "search_products", run: async (v: unknown) => (inputs.push(v), { ok: true }) } as unknown as ToolDefinition;
    return { tool, inputs };
  }
  const ctx = {} as Parameters<ToolDefinition["run"]>[1];

  it("fills in the session cap when the model passes none, keeps the model's own cap", async () => {
    const { tool, inputs } = spy();
    const t = withSessionCap(tool, () => 200);
    await t.run({ query: "smetana" }, ctx);
    await t.run({ query: "smetana", max_price_cents: 0 }, ctx);
    await t.run({ query: "smetana", max_price_cents: 150 }, ctx);
    expect(inputs).toEqual([{ query: "smetana", max_price_cents: 200 }, { query: "smetana", max_price_cents: 200 }, { query: "smetana", max_price_cents: 150 }]);
  });

  it("no cap, or another tool: unchanged", async () => {
    const { tool, inputs } = spy();
    await withSessionCap(tool, () => undefined).run({ query: "smetana" }, ctx);
    expect(inputs).toEqual([{ query: "smetana" }]);
    const other = { name: "get_product", run: async () => ({ ok: true }) } as unknown as ToolDefinition;
    expect(withSessionCap(other, () => 200)).toBe(other);
  });
});

describe("R5-2 engine: the cap carries into »pokaži še« (offline)", () => {
  function chat() {
    const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
    const history: { role: "user" | "assistant"; text: string }[] = [];
    let n = 0;
    return async (user: string) => {
      const out = { text: "", blocks: [] as MessageBlock[], offerIds: [] as string[] };
      for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: `t${n++}`, text: user, history: [...history], spPlus: true, savedProductIds: [], now: new Date(OCT30) }) as AsyncIterable<EngineEvent>) {
        if (ev.type === "text_delta") out.text += ev.text;
        else if (ev.type === "block") out.blocks.push(ev.block);
      }
      for (const b of out.blocks) if (b.type === "products") out.offerIds.push(...b.offerIds);
      history.push({ role: "user", text: user }, { role: "assistant", text: out.text });
      return out;
    };
  }
  const euros = (t: string) => [...t.matchAll(/(\d+),(\d{2})\s*€/g)].map((m) => Number(m[1]) * 100 + Number(m[2]));

  it("smetana za kuhanje → do 2 evra → pokaži še: Mu Cuisine 2,59 € never shown as within budget", async () => {
    const say = chat();
    await say("Imaš smetano za kuhanje?");
    const t2 = await say("Naj bo do 2 evra.");
    const t3 = await say("Pokaži še podobne.");
    for (const t of [t2, t3]) {
      expect(t.offerIds).not.toContain(`offer-${MU}`);
      if (!/presega|dražj|nad /i.test(t.text)) expect(euros(t.text).every((c) => c <= 200)).toBe(true);
    }
  });
});
