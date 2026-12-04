/**
 * "Imate čokolado Lindt?" → "Pa Milka?" (dev j-lindt): the follow-up asks for Milka chocolate, but the turn searched
 * "Milka" alone and showed Milka biscuits and a Milka croissant as cards. A follow-up that names only another brand keeps
 * the kind of product of the conversation, generally (no brand is special-cased), and off-kind cards are not shown.
 */
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { TurnLedger } from "@/lib/assistant/v2/ledger";
import { brandFollowUp, emptyState } from "@/lib/assistant/v2/state";
import { getTool } from "@/lib/assistant/v2/tools";

const ASOF = "2026-10-30";
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: ASOF, spPlus: true, savedProductIds: [] };

async function ledgerFor(query: string): Promise<TurnLedger> {
  const tool = getTool("search_products")!;
  const parsed = tool.parse({ query, max_price_cents: null, diet: null, exclude_terms: null, banner: null, include_expired: false, limit: 20, offset: 0 });
  if (!parsed.ok) throw new Error(parsed.message);
  const r = await tool.run(parsed.value, ctx);
  if (!r.ok) throw new Error("search_products failed");
  const l = new TurnLedger(ASOF);
  l.addResult(r);
  return l;
}

describe("brand-only follow-up keeps the product kind", () => {
  it("carries the kind of the previous question over to the new brand", () => {
    const s = emptyState();
    for (const text of ["Pa Milka?", "Milka pa?", "Kaj pa Milka?", "In Milka, koliko stane?"]) {
      expect(brandFollowUp("Imate čokolado Lindt?", text, s)).toMatchObject({ brand: ["milka"], kind: ["cokolado"], kindLabel: "čokolado", brandLabel: "Milka" });
    }
    // Another brand and kind: nothing is specific to chocolate or Milka.
    expect(brandFollowUp("Imate pivo Union?", "Pa Laško?", s)).toMatchObject({ kind: ["pivo"] });
  });

  it("keeps only kind words the conversation confirms (a misspelt brand is not a kind)", () => {
    const s = emptyState();
    s.referents.lastQuery = "cokolada";
    expect(brandFollowUp("Imate cokolado lint?", "Pa Milka?", s)?.kind).toEqual(["cokolado"]);
  });

  it("falls back to the last query when the previous question names no kind", () => {
    const s = emptyState();
    s.referents.lastQuery = "cokolado milka";
    expect(brandFollowUp("Hvala", "Pa Gorenjka?", s)?.kind).toEqual(["cokolado"]);
  });

  it("does not apply when the message names a kind itself or is not elliptical", () => {
    const s = emptyState();
    expect(brandFollowUp("Imate čokolado Lindt?", "Pa Milka keksi?", s)).toBeNull();
    expect(brandFollowUp("Imate čokolado Lindt?", "Imate Milka?", s)).toBeNull();
    expect(brandFollowUp(undefined, "Pa Milka?", emptyState())).toBeNull();
  });

  it("hides off-kind cards once a product of the kind is known, and only then", async () => {
    const l = await ledgerFor("milka");
    const offer = (id: string) => l.resolve(id)?.offerId ?? "";
    expect(l.displayable("milka-keksi-4426", offer("milka-keksi-4426"))).toBe(true);
    l.setDisplayPolicy({ kind: ["cokolado"] });
    expect(l.displayable("milka-cokolada-4426", offer("milka-cokolada-4426"))).toBe(true);
    expect(l.displayable("milka-keksi-4426", offer("milka-keksi-4426"))).toBe(false);
    expect(l.displayable("milka-rogljic-4426", offer("milka-rogljic-4426"))).toBe(false);

    // A kind no surfaced product has (the reading may be wrong): nothing is hidden for it.
    const k = await ledgerFor("milka keksi");
    k.setDisplayPolicy({ kind: ["sampon"] });
    expect(k.displayable("milka-keksi-4426", k.resolve("milka-keksi-4426")?.offerId ?? "")).toBe(true);
  });
});
