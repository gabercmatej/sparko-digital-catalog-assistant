import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { validateText } from "@/lib/assistant/v2/validator";
import { StreamGate } from "@/lib/assistant/v2/stream";
import { getTool } from "@/lib/assistant/v2/tools";

// R7-4: a product named by its one-word name (»cviček«, »refošk«) owns the price next to it; a shared category alias
// (»vino«, »sir«) names no one; a word of one product's brand (»Vinska« klet Colnar) is not another's name (»Vino«).
// After a removed price sentence, »Obe ceni veljata …« has nothing left to point at.

const ASOF = "2026-12-04";
const REFOSK = "vino-refosk-vinakoper-4426"; // 3,59 €
const CVICEK = "cvicek-ptp-colnar-1l-4426"; // 5,19 €
const EDAMEC = "sir-edamec-spar-postrezno-1kg-4426"; // 5,39 €
const MAASDAM = "sir-maasdam-frico-postrezno-1kg-4426"; // 8,49 €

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

describe("R7-4 price owner: one-word names and »X … pa Y«", () => {
  it("each price binds to the name right before it (refošk / cviček)", async () => {
    const l = await compared([REFOSK, CVICEK]);
    for (const s of [
      "Refošk stane 3,59 €, cviček pa 5,19 €.",
      "Refošk je cenejši: stane 3,59 €, cviček pa 5,19 €.",
      "Refošk (3,59 €) je cenejši od cvička (5,19 €).",
      "Refošk je cenejši od cvička: 3,59 € proti 5,19 €.",
      "Cviček PTP stane 5,19 €, refošk pa 3,59 €.",
      "Vino Refošk Vinakoper stane 3,59 €, Cviček PTP pa 5,19 €.",
      "- Vino Refošk, Vinakoper, 1 l: 3,59 €\n- Cviček PTP, Vinska klet Colnar, 1 l: 5,19 €",
    ])
      expect(flagged(s, l), s).toEqual([]);
  });

  it("a swapped pair stays blocked", async () => {
    const l = await compared([REFOSK, CVICEK]);
    expect(flagged("Refošk stane 5,19 €, cviček pa 3,59 €.", l)).toEqual(["5,19 € cena ne pripada izdelku", "3,59 € cena ne pripada izdelku"]);
    expect(flagged("Vino Refošk Vinakoper stane 5,19 €, Cviček PTP pa 3,59 €.", l)).toEqual(["5,19 € cena ne pripada izdelku", "3,59 € cena ne pripada izdelku"]);
    expect(flagged("Cenejši je cviček, ki stane 3,59 €.", l)).toEqual(["3,59 € cena ne pripada izdelku"]);
    expect(flagged("- Cviček PTP, Vinska klet Colnar, 1 l: 3,59 €", l)).toEqual(["3,59 € cena ne pripada izdelku"]);
  });

  it("the shared category alias names no one product", async () => {
    const l = await compared([REFOSK, CVICEK]);
    expect(flagged("Vino stane 3,59 € ali 5,19 €.", l)).toEqual([]);
  });

  it("another pair sharing a category alias (sir edamec / sir maasdam)", async () => {
    const l = await compared([EDAMEC, MAASDAM]);
    expect(flagged("Cenejši je edamec, ki stane 5,39 €, maasdam pa 8,49 €.", l)).toEqual([]);
    expect(flagged("Cenejši je edamec, ki stane 8,49 €, maasdam pa 5,39 €.", l)).toEqual(["8,49 € cena ne pripada izdelku", "5,39 € cena ne pripada izdelku"]);
    expect(flagged("Sir stane 5,39 € ali 8,49 €.", l)).toEqual([]);
  });
});

describe("R7-4 orphan references after a removed price sentence", () => {
  const run = (l: TurnLedger, text: string) => {
    const g = new StreamGate(l, { drop: true });
    for (let i = 0; i < text.length; i += 7) g.push(text.slice(i, i + 7));
    g.end();
    return g;
  };

  it("»Obe ceni …« goes with the removed prices", async () => {
    const g = run(await compared([REFOSK, CVICEK]), "Refošk je cenejši. Refošk stane 5,19 €, cviček pa 3,59 €. Obe ceni veljata s kartico SPAR plus. Želiš še kaj?");
    expect(g.violations).toHaveLength(1);
    expect(g.released.replace(/\s+/g, " ").trim()).toBe("Refošk je cenejši. Želiš še kaj?");
    expect(g.dropped.some((d) => d.includes("refers to a removed sentence"))).toBe(true);
  });

  it("»Ta cena …« / »Razlika je …« without an amount go too; with their own verified amount they stay", async () => {
    const l = await compared([REFOSK, CVICEK]);
    expect(run(l, "Cviček stane 3,59 €. Ta cena velja do 3. 11. 2026. Želiš še kaj?").released.trim()).toBe("Želiš še kaj?");
    expect(run(l, "Cviček stane 3,59 €. Razlika je opazna. Želiš še kaj?").released.trim()).toBe("Želiš še kaj?");
    expect(run(l, "Cviček stane 3,59 €. Razlika je 1,60 €.").released.trim()).toBe("Razlika je 1,60 €.");
  });

  it("the same words after a kept sentence are untouched", async () => {
    const text = "Refošk stane 3,59 €, cviček pa 5,19 €. Obe ceni veljata s kartico SPAR plus.";
    expect(run(await compared([REFOSK, CVICEK]), text).released).toBe(text);
  });
});
