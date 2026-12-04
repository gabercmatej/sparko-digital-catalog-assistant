/**
 * A comparison pair may name only one of its products when the previous sentence names the other (e-wc-papir probe):
 * "… Paloma …, Violeta … . Na rolico je Violeta cenejša, 0,27 € proti 0,47 €." 0,47 € is Paloma's per-piece price.
 */
import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { validateText } from "@/lib/assistant/v2/validator";
import { getCatalogRepository } from "@/lib/catalog/repository";

const ASOF = "2026-12-04";
const tools = createCatalogTools(getCatalogRepository());
const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: false, savedProductIds: [] as string[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const run = async (name: string, input: Any): Promise<Any> => tools.find((t) => t.name === name)!.run(input, ctx);

async function ledger(): Promise<TurnLedger> {
  const r = await run("search_products", { query: "toaletni papir" });
  expect(r.ok).toBe(true);
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return l;
}

const FIRST = "Če primerjaš celotno pakiranje, je **Paloma** cenejša: 4,69 € za 10 rolic, **Violeta** pa 5,39 € za 20 rolic.";

describe("comparison pair across sentences", () => {
  it("the partner product named in the previous sentence owns the other amount", async () => {
    const l = await ledger();
    expect(validateText(`${FIRST} Na rolico je **Violeta** cenejša, 0,27 € proti 0,47 €.`, l)).toEqual([]);
  });

  it("an amount that belongs to neither product is still flagged", async () => {
    const l = await ledger();
    expect(validateText(`${FIRST} Na rolico je **Violeta** cenejša, 0,27 € proti 0,52 €.`, l).length).toBeGreaterThan(0);
  });

  it("without the previous sentence naming the partner, the amount is still flagged", async () => {
    const l = await ledger();
    expect(validateText("Imam dve možnosti. Na rolico je **Violeta** cenejša, 0,27 € proti 0,47 €.", l).length).toBeGreaterThan(0);
  });

  it("the partner must be the bound product's own amount", async () => {
    const l = await ledger();
    // 0,47 € is Paloma's, but 0,31 € is not Violeta's: no pair excuse.
    expect(validateText(`${FIRST} Na rolico je **Violeta** cenejša, 0,31 € proti 0,47 €.`, l).length).toBeGreaterThan(0);
  });
});
