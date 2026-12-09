/**
 * S8 Lead 4 (WP-A): dietVerdict. Unknown is never compatible, non-food is not applicable, doubtful processed
 * foods are not vegan unless printed, and a dietary reason is only ever shown on printed data.
 */
import { describe, expect, it } from "vitest";
import { getKnowledge, hasDiet, valueOf } from "@/lib/catalog/knowledge";
import { products } from "@/lib/catalog";
import { compatibleWithDiet, compatibleWithDiets, dietVerdict, printedDietClaim, printedDietLabelDiet } from "@/lib/personalization/diet";
import { applyStated } from "@/lib/personalization/learn";
import { rankRecommendations, type RecSurface } from "@/lib/personalization/rank";
import { DIETARY_OPTIONS, newProfile } from "@/lib/personalization/schema";
import type { Product } from "@/lib/types";

const NOW = new Date("2026-10-28T11:00:00Z");
const base = products[0];
const fixture = (id: string, name: string, categories: string[]): Product => ({ ...base, id, identityKey: id, name, categories, aliases: [], descriptor: null, line: null, brand: null });
const named = (re: RegExp) => products.filter((p) => re.test(p.name));
const subType = (p: Product) => {
  const k = getKnowledge(p.id);
  return k ? valueOf(k.subType) : null;
};

describe("dietVerdict basics", () => {
  it("exposes status / basis / why and keeps compatibleWithDiet = compatible or not_applicable", () => {
    for (const d of DIETARY_OPTIONS) {
      for (const p of products) {
        const v = dietVerdict(p, d);
        expect(["compatible", "incompatible", "unknown", "not_applicable"]).toContain(v.status);
        expect(["printed", "classified", "category", "non_food", "none"]).toContain(v.basis);
        expect(v.why.length).toBeGreaterThan(0);
        expect(compatibleWithDiet(p, d)).toBe(v.status === "compatible" || v.status === "not_applicable");
      }
    }
    expect(compatibleWithDiets(products[0], [])).toBe(true);
  });

  it("unknown is never compatible: edible or uncategorised products without a knowledge row", () => {
    for (const p of [fixture("fx-unk-edible", "Nekaj dobrega", ["osnovna-zivila"]), fixture("fx-unk-nocat", "Nekaj", []), fixture("fx-unk-drugo", "Stvar", ["drugo"])]) {
      for (const d of DIETARY_OPTIONS) {
        expect(dietVerdict(p, d).status, `${p.name} ${d}`).toBe("unknown");
        expect(compatibleWithDiet(p, d)).toBe(false);
      }
    }
  });

  it("non-food without a knowledge row is not_applicable (and stays compatible); mixed food/non-food is not", () => {
    for (const cat of ["cistila", "nega", "higiena", "kuhinja", "dom", "gospodinjstvo", "vrt"]) {
      const p = fixture(`fx-nf-${cat}`, "Nekaj za dom", [cat]);
      for (const d of DIETARY_OPTIONS) {
        expect(dietVerdict(p, d)).toMatchObject({ status: "not_applicable", basis: "non_food" });
        expect(compatibleWithDiet(p, d)).toBe(true);
      }
    }
    expect(dietVerdict(fixture("fx-nf-mixed", "Nekaj", ["dom", "osnovna-zivila"]), "vegansko").status).toBe("unknown");
    expect(dietVerdict(fixture("fx-nf-mixed2", "Nekaj", ["dom", "drugo"]), "vegansko").status).toBe("unknown");
  });

  it("meat and fish stay excluded for vegetarians and vegans (S7 F2)", () => {
    const flesh = products.filter((p) => p.categories.some((c) => ["meso", "perutnina", "mesni-izdelki", "ribe"].includes(c)) && !hasPrintedVeg(p));
    expect(flesh.length).toBeGreaterThan(10);
    for (const p of flesh) for (const d of ["vegetarijansko", "vegansko"]) expect(compatibleWithDiet(p, d), `${p.name} ${d}`).toBe(false);
  });

  it("printed flags still make a product compatible, with basis printed", () => {
    const printed = products.filter((p) => {
      const k = getKnowledge(p.id);
      return k && hasDiet(k, "vegan");
    });
    expect(printed.length).toBeGreaterThan(0);
    for (const p of printed) {
      for (const d of ["vegansko", "vegetarijansko", "brez-laktoze"]) expect(dietVerdict(p, d), `${p.name} ${d}`).toMatchObject({ status: "compatible", basis: "printed" });
    }
    const lf = products.filter((p) => {
      const k = getKnowledge(p.id);
      return k && hasDiet(k, "lactose_free");
    });
    for (const p of lf) expect(dietVerdict(p, "brez-laktoze")).toMatchObject({ status: "compatible", basis: "printed" });
  });
});

function hasPrintedVeg(p: Product): boolean {
  const k = getKnowledge(p.id);
  return !!k && (hasDiet(k, "vegan") || hasDiet(k, "vegetarian"));
}

describe("vegan tightening (QA R2)", () => {
  const R2 = [/instant bela kava/i, /božični kruh z brusnicami/i, /proteinski kruh/i, /testenine pujsa pepa/i];

  it("the four R2 products (real rows where present, fixtures otherwise) are never compatible for vegans", () => {
    const rows = R2.flatMap(named);
    const fx = [
      fixture("fx-r2-kava", "Instant bela kava BenQuick", ["kava", "pijace"]),
      fixture("fx-r2-bozic", "Božični kruh z brusnicami", ["kruh", "pekovsko"]),
      fixture("fx-r2-prot", "Proteinski kruh", ["kruh", "pekovsko"]),
      fixture("fx-r2-pujsa", "Testenine Pujsa Pepa", ["testenine", "kosilo"]),
    ];
    for (const p of [...rows, ...fx]) {
      expect(compatibleWithDiet(p, "vegansko"), p.name).toBe(false);
      expect(dietVerdict(p, "vegansko").status, p.name).not.toBe("compatible");
    }
  });

  it("no product is classified-compatible for vegans with a bread, pasta, crisps, wine or beer kind", () => {
    const banned = new Set(["kruh", "hlebec", "tortilja", "grisini", "testenine", "spageti", "makaroni", "rezanci", "cips", "vino", "penina", "sampanjec", "pivo", "radler"]);
    for (const p of products) {
      const v = dietVerdict(p, "vegansko");
      if (v.status === "compatible" && v.basis === "classified") expect(banned.has(subType(p) ?? ""), p.name).toBe(false);
    }
    const breads = products.filter((p) => ["kruh", "hlebec", "testenine", "spageti", "cips", "pivo", "vino"].includes(subType(p) ?? ""));
    expect(breads.length).toBeGreaterThan(0);
    for (const p of breads) {
      const v = dietVerdict(p, "vegansko");
      expect(v.status === "compatible" ? v.basis : "ok", p.name).toBe(v.status === "compatible" ? "printed" : "ok");
    }
  });

  it("white / instant / cappuccino coffee is excluded for vegans and the lactose-free; plain coffee is not", () => {
    const coffee = products.find((p) => subType(p) === "kava" && dietVerdict(p, "vegansko").status === "compatible");
    if (coffee) {
      for (const [name, d, ok] of [["Instant bela kava", "vegansko", false], ["Kava 3v1 mix", "vegansko", false], ["Cappuccino kava", "brez-laktoze", false], ["Latte kava", "brez-laktoze", false], ["Instant kava", "brez-laktoze", true]] as const) {
        const mixed = { ...coffee, name };
        expect(compatibleWithDiet(mixed, d), `${name} ${d}`).toBe(ok);
      }
    }
    expect(compatibleWithDiet({ ...fixture("fx-kava", "Instant bela kava", ["kava"]) }, "brez-laktoze")).toBe(false);
  });

  it("vegetarian: wine, beer and sparkling wine are unknown unless printed", () => {
    const drinks = products.filter((p) => ["vino", "penina", "sampanjec", "pivo", "radler"].includes(subType(p) ?? ""));
    expect(drinks.length).toBeGreaterThan(0);
    for (const p of drinks) {
      const v = dietVerdict(p, "vegetarijansko");
      if (v.basis !== "printed") expect(v.status, p.name).toBe("unknown");
    }
  });
});

describe("printed-only dietary claims (QA R1)", () => {
  const veganP = (id = "fx-v") => ({ ...fixture(id, "Vegan burger", ["zamrznjeno"]) });

  it("a vegan product printed only as vegan is not labelled vegetarian or lactose-free", () => {
    const p = veganP();
    expect(printedDietClaim(p, "vegansko")).toBe(true);
    expect(printedDietClaim(p, "vegetarijansko")).toBe(false);
    expect(printedDietClaim(p, "brez-laktoze")).toBe(false);
    expect(printedDietLabelDiet(p, ["vegansko", "vegetarijansko"])).toBe("vegansko");
    expect(printedDietLabelDiet(p, ["vegetarijansko"])).toBeNull();
    expect(printedDietLabelDiet(p, ["brez-laktoze"])).toBeNull();
  });

  it("prefers the most specific printed diet the user stated", () => {
    const p = fixture("fx-both", "Vegansko in brez laktoze, brez glutena", ["zamrznjeno"]);
    expect(printedDietLabelDiet(p, ["brez-glutena", "brez-laktoze", "vegansko"])).toBe("vegansko");
    expect(printedDietLabelDiet(p, ["brez-glutena", "brez-laktoze"])).toBe("brez-laktoze");
    expect(printedDietLabelDiet(fixture("fx-none", "Kruh", ["kruh"]), [...DIETARY_OPTIONS])).toBeNull();
  });

  it("reads printed 'brez glutena' / 'brez laktoze' wording in the name, tolerant of spacing", () => {
    const gf = fixture("fx-gf", "Testenine BREZ  GLUTENA", ["testenine"]);
    expect(printedDietClaim(gf, "brez-glutena")).toBe(true);
    expect(printedDietClaim(gf, "brez-laktoze")).toBe(false);
    const lf = fixture("fx-lf", "Mleko brez laktoze 1,5 %", ["mleko"]);
    expect(printedDietClaim(lf, "brez-laktoze")).toBe(true);
    expect(printedDietClaim(lf, "brez-glutena")).toBe(false);
    expect(printedDietClaim(fixture("fx-x", "Mleko 3,5 %", ["mleko"]), "brez-laktoze")).toBe(false);
  });

  const SURFACES: RecSurface[] = ["home", "collection", "discounts", "new_catalogs", "chat"];
  const LABEL_DIET: Record<string, string> = { vegetarijansko: "vegetarijansko", "brez laktoze": "brez-laktoze", "brez glutena": "brez-glutena", vegansko: "vegansko" };

  for (const diets of [["vegansko"], ["vegansko", "vegetarijansko"], ["vegetarijansko", "brez-laktoze", "brez-glutena"]] as const) {
    it(`${diets.join("+")}: a dietary reason is only shown on printed data and names a stated diet`, () => {
      const profile = { ...newProfile("r1", NOW), enabled: true };
      for (const d of diets) applyStated(profile, { kind: "dietary", value: d, polarity: "like" }, NOW);
      for (const surface of SURFACES) {
        for (const r of rankRecommendations(profile, { now: NOW, surface, limit: 12 })) {
          const m = /^Po tvoji nastavitvi: (vegetarijansko|vegansko|brez laktoze|brez glutena)\.$/.exec(r.reasonText);
          if (!m) continue;
          const diet = LABEL_DIET[m[1]];
          const p = products.find((x) => x.id === r.productId)!;
          expect(diets as readonly string[], r.reasonText).toContain(diet);
          expect(printedDietClaim(p, diet), `${p.name}: ${r.reasonText}`).toBe(true);
          if ((diets as readonly string[]).includes("vegansko") && printedDietClaim(p, "vegansko")) expect(m[1]).toBe("vegansko");
        }
      }
    });
  }
});
