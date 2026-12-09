/**
 * S8 Lead 4 (wave 2): negated / contradicted printed diet wording is never a printed diet claim.
 * "ni vegansko", "ni primerno za vegane", "nevegansko", "ni brez glutena", "vsebuje mleko", "lahko vsebuje sledi
 * glutena" must not produce a printed label, a "compatible" verdict, or a dietary reason.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getKnowledge, hasDiet, hasVariant } from "@/lib/catalog/knowledge";
import { getOffer, products } from "@/lib/catalog";
import { compatibleWithDiet, dietVerdict, printedDietClaim, printedDietLabelDiet } from "@/lib/personalization/diet";
import { dietNegation } from "@/lib/personalization/negation";
import { DIETARY_OPTIONS } from "@/lib/personalization/schema";
import type { Product } from "@/lib/types";

const base = products[0];
const fixture = (id: string, name: string, categories: string[], extra: Partial<Product> = {}): Product => ({
  ...base, id, identityKey: id, name, categories, aliases: [], descriptor: null, line: null, brand: null, ...extra,
});
/** A real product that carries the knowledge flag / variant, renamed so its printed wording negates it. */
const withFlag = (test: (p: Product) => boolean) => {
  const p = products.find(test);
  if (!p) throw new Error("fixture product with the printed flag not found");
  return p;
};

describe("dietNegation: wording", () => {
  const neg: Array<[string, (typeof DIETARY_OPTIONS)[number]]> = [
    ["Sojin napitek, ni vegansko", "vegansko"],
    ["Žele bonboni NI VEGANSKO", "vegansko"],
    ["Ni primerno za vegane", "vegansko"],
    ["izdelek ni primeren za vegetarijance", "vegetarijansko"],
    ["Nevegansko pecivo", "vegansko"],
    ["non-vegan", "vegansko"],
    ["not vegan", "vegansko"],
    ["Piškoti, ni brez glutena", "brez-glutena"],
    ["Ta izdelek ni brez laktoze", "brez-laktoze"],
    ["Ne vsebuje oznake vegan", "vegansko"],
    ["Vegan namaz, vsebuje mleko", "vegansko"],
    ["Vsebuje jajca", "vegansko"],
    ["vsebuje želatino", "vegetarijansko"],
    ["Brez glutena. Lahko vsebuje sledi glutena", "brez-glutena"],
    ["Lahko vsebuje pšenico", "brez-glutena"],
    ["sledi glutena", "brez-glutena"],
    ["vsebuje laktozo", "brez-laktoze"],
    ["Vsebuje manj laktoze", "brez-laktoze"],
  ];
  it.each(neg)("negates %j for %s", (text, diet) => {
    expect(dietNegation(text, diet)).not.toBeNull();
  });

  const pos: Array<[string, (typeof DIETARY_OPTIONS)[number]]> = [
    ["Vegan burger", "vegansko"],
    ["Vegansko, ne vsebuje mleka", "vegansko"],
    ["Ne vsebuje glutena", "brez-glutena"],
    ["Brez glutena, ne vsebuje pšenice", "brez-glutena"],
    ["Mleko brez laktoze 1,5 % m.m.", "brez-laktoze"],
    ["Vsebuje mleko brez laktoze", "brez-laktoze"],
    ["Vegan čokolada, lahko vsebuje sledi mleka", "vegansko"],
    ["Vegetarijanski burger", "vegetarijansko"],
    ["Brezglutenski kruh", "brez-glutena"],
    ["Sojin napitek. Ni sladkan", "vegansko"],
    ["Vegansko", "vegetarijansko"],
  ];
  it.each(pos)("does not negate %j for %s", (text, diet) => {
    expect(dietNegation(text, diet)).toBeNull();
  });

  it("does not let a negation in one field reach a claim in another field (clauses are bounded)", () => {
    expect(dietNegation("Ni sladkano . Vegansko", "vegansko")).toBeNull();
    expect(dietNegation("Ni sladkano, vegansko", "vegansko")).toBeNull();
  });
});

describe("negated wording on a product is never a printed claim", () => {
  it("name text: 'ni vegansko' is not a vegan claim, 'ni brez glutena' is not a gluten-free claim", () => {
    const a = fixture("fx-neg-1", "Sadni žele, ni vegansko", ["sladko"]);
    expect(printedDietClaim(a, "vegansko")).toBe(false);
    expect(dietVerdict(a, "vegansko").status).toBe("incompatible");
    expect(dietVerdict(a, "vegansko").why).toMatch(/^printed_negation:/);
    expect(printedDietLabelDiet(a, ["vegansko"])).toBeNull();

    const b = fixture("fx-neg-2", "Piškoti ni brez glutena", ["sladko"]);
    expect(printedDietClaim(b, "brez-glutena")).toBe(false);
    expect(compatibleWithDiet(b, "brez-glutena")).toBe(false);

    const c = fixture("fx-neg-3", "Napitek", ["pijace"], { descriptor: "ni brez laktoze" });
    expect(printedDietClaim(c, "brez-laktoze")).toBe(false);
    expect(compatibleWithDiet(c, "brez-laktoze")).toBe(false);
  });

  it("a knowledge flag does not override negated wording on the same product (vegan flag + 'ni vegansko')", () => {
    const real = withFlag((p) => {
      const k = getKnowledge(p.id);
      return !!k && (hasDiet(k, "vegan") || hasVariant(k, "vegan"));
    });
    const p = { ...real, name: `${real.name}, ni vegansko`, aliases: [] };
    expect(printedDietClaim(p, "vegansko")).toBe(false);
    expect(dietVerdict(p, "vegansko").status).toBe("incompatible");
    // vegan is also accepted as printed proof for vegetarian / lactose-free: a negated vegan flag must not be used.
    for (const d of ["vegetarijansko", "brez-laktoze"] as const) {
      expect(dietVerdict(p, d).why, d).not.toMatch(/printed_(flag|variant):vegan/);
    }
  });

  it("a gluten-free flag with a traces warning is not compatible", () => {
    const real = withFlag((p) => {
      const k = getKnowledge(p.id);
      return !!k && (hasDiet(k, "gluten_free") || hasVariant(k, "brez_glutena"));
    });
    const p = { ...real, descriptor: "Lahko vsebuje sledi glutena" };
    expect(printedDietClaim(p, "brez-glutena")).toBe(false);
    expect(compatibleWithDiet(p, "brez-glutena")).toBe(false);
  });

  it("plain positive wording still counts", () => {
    expect(printedDietClaim(fixture("fx-pos-1", "Vegan namaz, ne vsebuje mleka", ["namazi"]), "vegansko")).toBe(true);
    expect(printedDietClaim(fixture("fx-pos-2", "Mleko brez laktoze", ["mlecni-izdelki"]), "brez-laktoze")).toBe(true);
    expect(printedDietClaim(fixture("fx-pos-3", "Kruh brez glutena", ["kruh"]), "brez-glutena")).toBe(true);
  });
});

describe("data guard: current catalog data", () => {
  it("no catalog product with a printed diet flag carries negated wording for that diet", () => {
    const hits: string[] = [];
    for (const p of products) {
      const text = [p.name, p.descriptor ?? "", p.line ?? "", ...p.aliases].join(" . ");
      for (const d of DIETARY_OPTIONS) {
        const n = dietNegation(text, d);
        if (n) hits.push(`${p.id} ${d} "${n}" -> ${dietVerdict(p, d).status}`);
        // Whatever the knowledge data says, a negated product is never compatible.
        if (n) expect(dietVerdict(p, d).status, `${p.id} ${d}`).toBe("incompatible");
      }
    }
    expect(hits).toEqual([]);
  });

  it("no printed source quote negates a diet the knowledge data marks as printed (build-knowledge has no negation guard)", () => {
    const FLAGS = { vegansko: "vegan", vegetarijansko: "vegetarian", "brez-glutena": "gluten_free", "brez-laktoze": "lactose_free" } as const;
    const VARIANTS = { vegansko: "vegan", "brez-glutena": "brez_glutena", "brez-laktoze": "brez_laktoze" } as Record<string, string>;
    const hits: string[] = [];
    let checked = 0;
    for (const file of ["catalog-sources.json", "historical-sources.json"]) {
      const json = JSON.parse(readFileSync(join(process.cwd(), "src/data", file), "utf8")) as { offers: Record<string, { sourceQuote?: string }> };
      expect(Object.keys(json.offers).length, file).toBeGreaterThan(100);
      for (const [offerId, o] of Object.entries(json.offers)) {
        const productId = getOffer(offerId)?.productId;
        if (!productId || !o.sourceQuote) continue;
        const k = getKnowledge(productId);
        if (!k) continue;
        checked++;
        for (const d of DIETARY_OPTIONS) {
          const marked = hasDiet(k, FLAGS[d]) || (VARIANTS[d] ? hasVariant(k, VARIANTS[d]) : false);
          const n = marked ? dietNegation(o.sourceQuote, d) : null;
          if (n) hits.push(`${file} ${productId} ${d} "${n}"`);
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(hits).toEqual([]);
  });
});
