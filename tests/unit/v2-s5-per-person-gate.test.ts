/**
 * Ruling E4.1 (strict): a per-person amount is a verified total divided by a count the user stated. find_recipes
 * divides by the recipe's own servings when none was asked (h-vecerja-generic: "na osebo 2,54 €" for "kaj za
 * večerjo"); that amount must not reach the model or the ledger.
 */
import { describe, expect, it } from "vitest";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { gatePerPerson } from "@/lib/assistant/v2/perPersonGate";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import { validateText } from "@/lib/assistant/v2/validator";
import { formatPrice } from "@/lib/catalog";
import { getCatalogRepository } from "@/lib/catalog/repository";

const ASOF = "2026-12-04";
const tools = createCatalogTools(getCatalogRepository());
const ctx = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: false, savedProductIds: [] as string[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const run = async (name: string, input: Any): Promise<Any> => tools.find((t) => t.name === name)!.run(input, ctx);

function ledgerFor(userText: string): TurnLedger {
  const l = new TurnLedger(ASOF);
  l.addUserText(userText);
  return l;
}

describe("per-person amounts only for a count the user stated", () => {
  it("no count stated: the recipe's default per-person amount is removed from data and facts", async () => {
    const r = await run("find_recipes", { query: "večerja" });
    expect(r.ok).toBe(true);
    const d = r.data.recipes[0];
    expect(d.per_person).not.toBeNull();
    const l = ledgerFor("Kaj naj skuham za večerjo?");
    const g = gatePerPerson("find_recipes", r, l.statedCounts());
    expect(g.data.recipes[0].per_person).toBeNull();
    expect(r.data.recipes[0].per_person).not.toBeNull(); // the tool's own data is not mutated
    l.addResult(g);
    const vs = validateText(`Recept stane ${formatPrice(d.total_cents)}, na osebo ${formatPrice(d.per_person.cents)}.`, l);
    expect(vs.length).toBeGreaterThan(0);
  });

  it("a count the user stated (digits or words) keeps the tool's per-person amount", async () => {
    for (const text of ["Kaj za večerjo za 6 oseb?", "Večerja za šest oseb?"]) {
      const r = await run("find_recipes", { query: "večerja", servings: 6 });
      const l = ledgerFor(text);
      const g = gatePerPerson("find_recipes", r, l.statedCounts());
      expect(g).toBe(r);
      l.addResult(g);
      const d = g.data.recipes[0];
      expect(validateText(`Na osebo (6): ${formatPrice(d.per_person.cents)}.`, l)).toEqual([]);
    }
  });

  it("servings the model picked for price_basket are removed when the user stated none", async () => {
    const s = await run("search_products", { query: "mleko" });
    const id = s.data.results[0].product_id;
    const r = await run("price_basket", { lines: [{ product_id: id, packs: 2 }], servings: 3 });
    expect(r.ok).toBe(true);
    expect(r.data.per_person).not.toBeNull();
    const g = gatePerPerson("price_basket", r, ledgerFor("Koliko stane to?").statedCounts());
    expect(g.data.per_person).toBeNull();
    expect(g.data.servings).toBeNull();
    expect(g.facts.some((f: Any) => f.ref === "basket_per_serving")).toBe(false);
    expect(gatePerPerson("price_basket", r, ledgerFor("Za 3 osebe, prosim.").statedCounts())).toBe(r);
  });
});
