/** Integration: Lead 4's applicability labels reach the offer surfaces through offerNotes().scope (live dataset). */
import { describe, expect, it } from "vitest";
import { getCatalog, offers } from "@/lib/catalog";
import { offerNotes, offerScopeLabel } from "@/components/product/offerNotes";

const byNote = (re: RegExp) => offers.filter((o) => o.availability?.restricted && re.test(o.availability.note ?? ""));

describe("offer scope label wiring", () => {
  it("labels DESPAR Koper offers", () => {
    const despar = offers.filter((o) => getCatalog(o.catalogId)?.retailer === "despar");
    expect(despar.length).toBeGreaterThan(0);
    for (const o of despar) expect(offerScopeLabel(o)).toBe("Samo DESPAR Koper");
  });

  it("labels INTERSPAR-only offers and INTERSPAR + hypermarket offers distinctly", () => {
    const only = byNote(/^SAMO V INTERSPARIH$/);
    const hyper = byNote(/IN HIPERMARKETIH/);
    expect(only.length).toBeGreaterThan(0);
    expect(hyper.length).toBeGreaterThan(0);
    for (const o of only) expect(offerScopeLabel(o)).toBe("Samo v INTERSPAR");
    for (const o of hyper) expect(offerScopeLabel(o)).toBe("V INTERSPAR in hipermarketih SPAR");
  });

  it("never labels national offers and keeps the printed note unchanged", () => {
    const national = offers.filter((o) => !o.availability?.restricted && getCatalog(o.catalogId)?.retailer === "spar" && !getCatalog(o.catalogId)?.availability);
    expect(national.length).toBeGreaterThan(0);
    for (const o of national) expect(offerNotes(o)).toMatchObject({ availability: null, scope: null });
    const [restricted] = byNote(/DESPAR Koper/);
    expect(offerNotes(restricted).availability).toBe("Samo v trgovini DESPAR Koper.");
  });
});
