import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { repairRanges, validateText } from "@/lib/assistant/v2/validator";
import { StreamGate } from "@/lib/assistant/v2/stream";
import { getTool } from "@/lib/assistant/v2/tools";
import { brandFollowUp, chatQuery, contentWords, emptyState, rememberQuery } from "@/lib/assistant/v2/state";
import { withSessionCap } from "@/lib/assistant/v2/engine";
import type { ToolDefinition } from "@/lib/assistant/v2/contracts";

const ASOF = "2026-12-04";
const MOLLY_XXL = "molly-priboljsek-za-macke-xxl-150g-4426"; // 1,19 €
const MOLLY_LOSOS = "molly-poslastica-za-macke-piscanec-sir-losos-70g-4426"; // 0,55 € (redno 0,69 €)
const MOLLY_TRAVA = "molly-poslastica-za-macke-s-macjo-travo-70g-4426"; // 0,59 € (redno 0,79 €)
const WHISKAS_BRIKETI = "whiskas-briketi-za-macke-14kg-4426"; // 5,49 €
const WHISKAS_MOKRA = "whiskas-macja-mokra-hrana-4x85g-4426"; // 4,96 €

async function compared(ids: string[]): Promise<TurnLedger> {
  const t = getTool("compare_products")!;
  const parsed = t.parse({ product_ids: ids });
  if (!parsed.ok) throw new Error("parse");
  const r = await t.run(parsed.value, { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] } as never);
  if (!r.ok) throw new Error("compare_products failed");
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return l;
}
const flagged = (text: string, l: TurnLedger) => validateText(text, l).map((v) => `${v.raw} ${v.reason}`);
const cats = () => compared([WHISKAS_BRIKETI, WHISKAS_MOKRA, MOLLY_XXL, MOLLY_LOSOS, MOLLY_TRAVA]);
const run = (l: TurnLedger, text: string) => {
  const g = new StreamGate(l, { drop: true });
  for (let i = 0; i < text.length; i += 7) g.push(text.slice(i, i + 7));
  g.end();
  return g;
};

describe("R7-5a price ranges: X = lowest, Y = highest of the named products", () => {
  it("a-macke: »poslastice Molly med 0,59 € in 1,19 €« is wrong and is repaired to the poslastice's true range", async () => {
    const l = await cats();
    const s = "Ostale poslastice Molly so med 0,59 € in 1,19 €.";
    expect(flagged(s, l).some((f) => f.includes("razpon cen"))).toBe(true);
    expect(repairRanges(s, l)).toBe("Ostale poslastice Molly so med 0,55 € in 0,59 €.");
    const g = run(l, `Whiskas briketi stanejo 5,49 €. ${s} Želiš še kaj?`);
    expect(g.released).toContain("med 0,55 € in 0,59 €");
    expect(g.released).not.toContain("1,19");
    expect(g.violations).toHaveLength(0);
  });

  it("the whole brand: »Molly izdelki od 0,59 € do 1,19 €« → od 0,55 € do 1,19 €", async () => {
    const l = await cats();
    expect(repairRanges("Izdelki Molly stanejo od 0,59 € do 1,19 €.", l)).toBe("Izdelki Molly stanejo od 0,55 € do 1,19 €.");
  });

  it("a correct range passes untouched", async () => {
    const l = await cats();
    for (const s of ["Poslastice Molly so med 0,55 € in 0,59 €.", "Izdelki Molly stanejo od 0,55 € do 1,19 €.", "Whiskas: 4,96–5,49 €."]) {
      expect(flagged(s, l), s).toEqual([]);
      expect(repairRanges(s, l), s).toBe(s);
    }
  });

  it("a range over a subset (Whiskas only, Molly also in the ledger) is checked against the subset", async () => {
    const l = await cats();
    expect(flagged("Izdelki Whiskas so med 4,96 € in 5,49 €.", l)).toEqual([]);
    expect(repairRanges("Izdelki Whiskas so med 0,55 € in 5,49 €.", l)).toBe("Izdelki Whiskas so med 4,96 € in 5,49 €.");
  });

  it("EUR formatting: »0,59 EUR«, »€ 0,59«, »0,59–1,19 €« keep their form", async () => {
    const l = await cats();
    expect(repairRanges("Poslastice Molly so med 0,59 EUR in 1,19 EUR.", l)).toBe("Poslastice Molly so med 0,55 EUR in 0,59 EUR.");
    expect(repairRanges("Poslastice Molly so med € 0,59 in € 1,19.", l)).toBe("Poslastice Molly so med € 0,55 in € 0,59.");
    expect(repairRanges("Poslastice Molly: 0,59–1,19 €.", l)).toBe("Poslastice Molly: 0,55–0,59 €.");
  });

  it("regular prices: »redne cene med 0,69 € in 0,79 €« is the regular range; »sicer« too", async () => {
    const l = await cats();
    expect(flagged("Redne cene poslastic Molly so med 0,69 € in 0,79 €.", l)).toEqual([]);
  });

  it("dates, unit prices and savings are not price ranges", async () => {
    const l = await cats();
    for (const s of [
      "Katalog velja od 28. 10. do 3. 11. 2026.",
      "Poslastice Molly stanejo od 7,86 do 8,43 €/kg.",
      "Pri poslasticah Molly prihraniš med 0,14 € in 0,20 €.",
    ])
      expect(repairRanges(s, l), s).toBe(s);
  });

  it("a range that cannot be repaired is dropped", async () => {
    const l = await compared([MOLLY_LOSOS, WHISKAS_BRIKETI]);
    // One product of the brand: no lowest–highest to set; the claim is not verified either.
    const g = run(l, "Poslastice Molly so med 0,10 € in 0,20 €. Želiš še kaj?");
    expect(g.released.trim()).toBe("Želiš še kaj?");
  });
});

describe("R7-5e colloquial chat verbs are never product words", () => {
  it("chatQuery drops (i)mate / maš / mam / rabim / kolko / »a je«, keeps the product words", () => {
    expect(chatQuery("lindt cokolada mate")).toBe("lindt cokolada");
    expect(chatQuery("a maš Milka čokolado")).toBe("Milka čokolado");
    expect(chatQuery("a je Milka v akciji")).toBe("Milka v akciji");
    expect(chatQuery("mam rabim mleko")).toBe("mleko");
    expect(chatQuery("Kolko")).toBe("Kolko"); // nothing else: unchanged (the caller asks instead)
    expect(chatQuery("jogurt brez laktoze do 2 €")).toBe("jogurt brez laktoze do 2 €");
    expect(chatQuery("cenejše od Milka čokolade")).toBe("cenejše od Milka čokolade");
  });

  it("»Pa Milka?« after »lindt cokolada mate« carries »cokolada«, not »mate«", () => {
    const f = brandFollowUp("lindt cokolada mate", "Pa Milka?", emptyState());
    expect(f?.kind).toEqual(["cokolada"]);
    expect(f?.kindLabel).toBe("cokolada");
  });

  it("the carried query and the model's own search query lose the chat verb", async () => {
    expect(rememberQuery(emptyState(), "lindt cokolada mate").referents.lastQuery).toBe("lindt cokolada");
    const inputs: unknown[] = [];
    const tool = { name: "search_products", run: async (v: unknown) => (inputs.push(v), { ok: true }) } as unknown as ToolDefinition;
    await withSessionCap(tool, () => undefined).run({ query: "milka cokolada mate" }, {} as never);
    expect(inputs).toEqual([{ query: "milka cokolada" }]);
  });

  it("contentWords sees no product word in »mate« / »maš« / »kolko«", () => {
    expect(contentWords("lindt cokolada mate")).toEqual(["lindt", "cokolada"]);
    expect(contentWords("Kolko stane tisto?")).toEqual([]);
  });
});

describe("R7-5d »A ali/al B, kaj je ceneje« query", () => {
  it("drops the link and the comparatives, keeps both products", () => {
    expect(chatQuery("Paloma al Violeta cenejši")).toBe("Paloma Violeta");
    expect(chatQuery("bolj poceni Paloma ali Violeta")).toBe("Paloma Violeta");
    expect(chatQuery("Paloma oz. Violeta")).toBe("Paloma Violeta");
  });
});
