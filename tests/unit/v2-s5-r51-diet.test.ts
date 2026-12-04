/**
 * R5-1 (dev d-brez-glutena~embed t1): "Prijateljica ima celiakijo in pride na kosilo. Imate kruh brez glutena?" prefetched
 * find_recipes because "kosilo" stood in the context sentence, and the answer carried a recipe card nobody asked for (one
 * that need not be gluten free). The asking sentence decides whether a meal is requested; a stated diet with no meal
 * asked for gets no recipe card at all, whoever produced it.
 */
import { describe, expect, it } from "vitest";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine, mealRequest, noRecipeCards, withoutRecipeCards } from "@/lib/assistant/v2/engine";
import { statesDiet } from "@/lib/assistant/v2/state";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";

const CELIAC = "Prijateljica ima celiakijo in pride na kosilo. Imate kruh brez glutena?";
const OCT30 = "2026-10-30T10:00:00+01:00";

async function turn(text: string) {
  const engine = createV2Engine({ client: null, sessionStore: new InMemorySessionStore(), log: () => {} });
  const out = { text: "", tools: [] as string[], recipeIds: [] as string[] };
  for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t0", text, history: [], spPlus: true, savedProductIds: [], now: new Date(OCT30) }) as AsyncIterable<EngineEvent>) {
    if (ev.type === "text_delta") out.text += ev.text;
    else if (ev.type === "tool") out.tools.push(ev.name);
    else if (ev.type === "block" && ev.block.type === "recipe") out.recipeIds.push(ev.block.recipeId);
  }
  return out;
}

describe("R5-1: the asking sentence decides a meal request", () => {
  it("a meal word in a context sentence does not make a bread question a recipe request", () => {
    expect(mealRequest(CELIAC)).toBe(false);
    expect(mealRequest("Pride na kosilo. Imate kruh brez glutena?")).toBe(false);
    expect(mealRequest("Za večerjo imam goste. Koliko stane piščanec?")).toBe(false);
  });

  it("an asking sentence that asks for the meal or only for a suggestion still prefetches recipes", () => {
    for (const q of [
      "Kaj naj skuham za kosilo?",
      "Imam goste na kosilu, kaj predlagaš za kuhanje?",
      "Imam goste. Kaj predlagaš za kuhanje?",
      "Za kosilo bi rad nekaj s piščancem. Kaj priporočaš?",
      "Imamo 4 osebe za kosilo. Kaj je v akciji?",
      "Kuham večerjo za 4. Kaj mi svetuješ?",
    ]) expect(mealRequest(q), q).toBe(true);
  });
});

describe("R5-1: a stated diet with no meal asked for gets no recipe card", () => {
  it("states a diet / an intolerance", () => {
    for (const q of [CELIAC, "Imate mleko brez laktoze?", "Sem vegan, kaj imate?", "Sin je alergičen na oreščke. Kateri keksi so v akciji?"]) expect(statesDiet(q), q).toBe(true);
    expect(statesDiet("Imate kruh?")).toBe(false);
  });

  it("noRecipeCards: diet without a meal question yes, a recipe question with a diet no", () => {
    expect(noRecipeCards(CELIAC)).toBe(true);
    expect(noRecipeCards("Imate mleko brez laktoze?")).toBe(true);
    expect(noRecipeCards("Kaj naj skuham za kosilo brez glutena?")).toBe(false);
    expect(noRecipeCards("Kaj naj skuham za kosilo?")).toBe(false);
  });

  it("withoutRecipeCards drops recipe blocks and keeps everything else", async () => {
    async function* src(): AsyncGenerator<EngineEvent> {
      yield { type: "text_delta", text: "Kruh brez glutena:" };
      yield { type: "block", block: { type: "products", offerIds: ["o1"], layout: "card" } };
      yield { type: "block", block: { type: "recipe", recipeId: "kosilo-svedri-gobe-smetana" } };
    }
    const out: EngineEvent[] = [];
    for await (const ev of withoutRecipeCards(src())) out.push(ev);
    expect(out.map((e) => (e.type === "block" ? e.block.type : e.type))).toEqual(["text_delta", "products"]);
  });

  it("engine: the verbatim celiac question runs no find_recipes and shows no recipe card", async () => {
    const t = await turn(CELIAC);
    expect(t.tools).not.toContain("find_recipes");
    expect(t.recipeIds).toEqual([]);
    expect(t.text).not.toMatch(/recept/i);
  });

  it("engine: »Kaj naj skuham za kosilo?« still prefetches find_recipes and shows its card", async () => {
    const t = await turn("Kaj naj skuham za kosilo?");
    expect(t.tools).toContain("find_recipes");
    expect(t.recipeIds.length).toBe(1);
  });

  it("engine: »Imam goste na kosilu, kaj predlagaš za kuhanje?« still prefetches find_recipes", async () => {
    const t = await turn("Imam goste na kosilu, kaj predlagaš za kuhanje?");
    expect(t.tools).toContain("find_recipes");
  });
});
