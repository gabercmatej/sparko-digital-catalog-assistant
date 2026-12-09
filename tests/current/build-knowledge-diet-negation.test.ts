/**
 * S8 Lead 2: negation guard for printed diet labels in the knowledge builder.
 * Real-data finding: the committed catalogs contain NO negated diet label (checked name, descriptor, packSize and
 * sourceQuote of live + historical for ni/ne/niso/brez oznake/vsebuje/sledi next to vegan/vegetarij/glut/laktoz),
 * so the negation cases below are SYNTHETIC (Lead 4 phrases). Positive cases are real strings.
 */
import { describe, expect, it } from "vitest";
import { extractProduct, type SrcProduct } from "../../scripts/catalog/build-knowledge";
import { guardedSpan, negatedBefore, warningContradicts } from "../../scripts/catalog/diet-negation";

const mk = (over: Partial<SrcProduct>): SrcProduct => ({
  id: "t", identityKey: "t", name: "Test izdelek", brand: null, line: null, descriptor: null, packSize: "100 g", quantity: null, categories: [], ...over,
});
const dietOf = (p: Partial<SrcProduct>, quote: string | null = null) => extractProduct(mk(p), quote);

const VEGAN = /vegan\p{L}*/iu;
const GF = /brez\s+glutena|gluten[\s-]free/iu;

describe("positives still detected (real catalog strings)", () => {
  it("vegansko (hrustljavi-hrski-iz-kislega-testa-130g-p04-spec2026)", () => {
    const k = dietOf({ name: "Hrustljavi hrski iz kislega testa", descriptor: "iz kislega testa in z morsko soljo, vegansko" });
    expect(k.diet.vegan?.value).toBe(true);
    expect(k.variants.value).toContain("vegan");
  });
  it("veganska (veggie-veganska-cokolada-75g-p41-4926)", () => {
    expect(dietOf({ name: "Veganska čokolada", descriptor: "več vrst" }).diet.vegan?.value).toBe(true);
  });
  it("brez glutena (moka-mesanica-schar-p23-4826)", () => {
    const k = dietOf({ name: "Moka mešanica brez glutena", descriptor: "brez glutena", packSize: "1 kg" });
    expect(k.diet.gluten_free?.value).toBe(true);
    expect(k.variants.value).toContain("brez_glutena");
  });
  it("brez laktoze (alpsko-mleko-brez-laktoze-1l-p41-4926)", () => {
    expect(dietOf({ name: "Alpsko mleko brez laktoze", descriptor: "brez laktoze, polnomastno ali polposneto" }).diet.lactose_free?.value).toBe(true);
  });
  it("vegetarijansko", () => {
    expect(dietOf({ name: "Burger", descriptor: "vegetarijansko" }).diet.vegetarian?.value).toBe(true);
  });
  it("VEGANSKO in sourceQuote (offer-s-budget-psenicne-tortilje-4326)", () => {
    expect(dietOf({ name: "Pšenične tortilje" }, "NOVO S BUDGET PŠENIČNE TORTILJE 372 g, 6/1 VEGANSKO 0,99").diet.vegan?.value).toBe(true);
  });
  it("'brez' alone is not a negator; 'oznako porekla EU ni možno' after a label is irrelevant", () => {
    expect(guardedSpan("brez glutena", GF, "gluten_free")).toBe("brez glutena");
    expect(guardedSpan("vegansko. Na oznako porekla ni možno uveljavljati", VEGAN, "vegan")).toBe("vegansko");
  });
});

describe("negations never count (SYNTHETIC, Lead 4 phrases)", () => {
  it.each([
    ["ni vegansko", VEGAN, "vegan"],
    ["Izdelek ni vegansko", VEGAN, "vegan"],
    ["niso veganski", VEGAN, "vegan"],
    ["ne vegansko", VEGAN, "vegan"],
    ["not vegan", VEGAN, "vegan"],
    ["non vegan", VEGAN, "vegan"],
    ["NI VEGANSKO", VEGAN, "vegan"],
    ["ni brez glutena", GF, "gluten_free"],
    ["not gluten free", GF, "gluten_free"],
    ["vegansko brez oznake", VEGAN, "vegan"],
    ["brez oznake vegansko", VEGAN, "vegan"],
    ["ne vsebuje oznake vegansko", VEGAN, "vegan"],
    ["Ne vsebuje nobene oznake: vegansko", /vegan\p{L}*/iu, "vegan", true],
  ] as [string, RegExp, "vegan" | "gluten_free", boolean?][])("%s", (text, re, kind, expectSurvives) => {
    expect(guardedSpan(text, re, kind) !== null).toBe(Boolean(expectSurvives));
  });

  it("flows through extractProduct for vegan, vegetarian, gluten-free and variants", () => {
    const v = dietOf({ name: "Namaz", descriptor: "ni vegansko" });
    expect(v.diet.vegan).toBeUndefined();
    expect(v.variants.value).not.toContain("vegan");
    expect(dietOf({ name: "Burger", descriptor: "ni vegetarijansko" }).diet.vegetarian).toBeUndefined();
    const g = dietOf({ name: "Kruh", descriptor: "brez oznake brez glutena" });
    expect(g.diet.gluten_free).toBeUndefined();
    expect(g.variants.value).not.toContain("brez_glutena");
    expect(dietOf({ name: "Piškoti" }, "Ne vsebuje vegan oznake").diet.vegan).toBeUndefined();
  });

  it("vegetarian negations", () => {
    expect(guardedSpan("ni vegetarijansko", /vegetarijan\p{L}*/iu, "vegetarian")).toBeNull();
    expect(guardedSpan("vegetarijansko", /vegetarijan\p{L}*/iu, "vegetarian")).toBe("vegetarijansko");
  });
});

describe("allergen warnings that contradict the label", () => {
  it("lahko vsebuje sledi glutena contradicts brez glutena", () => {
    const t = "brez glutena. Lahko vsebuje sledi glutena.";
    expect(warningContradicts(t, "gluten_free")).toBe(true);
    expect(guardedSpan(t, GF, "gluten_free")).toBeNull();
    expect(guardedSpan("Brez glutena. Lahko vsebuje sledi soje.", GF, "gluten_free")).toBe("Brez glutena");
  });
  it("vsebuje mleko / jajca contradicts vegansko", () => {
    expect(guardedSpan("vegansko. Vsebuje mleko.", VEGAN, "vegan")).toBeNull();
    expect(guardedSpan("vegansko, vsebuje jajca", VEGAN, "vegan")).toBeNull();
    expect(guardedSpan("vegansko. Vsebuje soje.", VEGAN, "vegan")).toBe("vegansko");
  });
  it("real: \"Brez dodanega sladkorja. Vsebuje naravno prisotne sladkorje.\" stays sugar-free (spar-ramen-rezanci-300g-p13-4826)", () => {
    const q = "Brez dodanih barvil. Brez dodanega sladkorja. Vsebuje naravno prisotne sladkorje. RAMEN REZANCI 300 g";
    expect(dietOf({ name: "Ramen rezanci" }, q).diet.sugar_free?.value).toBe(true);
  });
  it("lactose-free milk may say 'vsebuje mleko' without contradiction", () => {
    expect(guardedSpan("brez laktoze, vsebuje mleko", /brez\s+laktoze/iu, "lactose_free")).toBe("brez laktoze");
    expect(guardedSpan("brez laktoze, vsebuje laktozo", /brez\s+laktoze/iu, "lactose_free")).toBeNull();
  });
});

describe("clause boundary and distance", () => {
  it("negation in a previous sentence does not suppress", () => {
    for (const sep of [". ", "; ", ": ", "! ", "? ", "\n"]) {
      expect(guardedSpan(`Ta izdelek ni na voljo${sep}vegansko`, VEGAN, "vegan")).toBe("vegansko");
    }
  });
  it("negator more than 4 words before the match does not suppress; exactly 4 does", () => {
    expect(negatedBefore("ni a b c d vegansko", "ni a b c d ".length)).toBe(false);
    expect(negatedBefore("ni a b c vegansko", "ni a b c ".length)).toBe(true);
    expect(guardedSpan("ni ena dva tri stiri pet vegansko", VEGAN, "vegan")).toBe("vegansko");
  });
  it("later clean match survives when an earlier one is negated", () => {
    expect(guardedSpan("ni vegansko. vegansko", VEGAN, "vegan")).toBe("vegansko");
  });
  it("whole-word negators only (no 'nebo', 'nikoli', 'ena' false hits) and diacritics-aware", () => {
    expect(guardedSpan("nežno vegansko", VEGAN, "vegan")).toBe("vegansko");
    expect(guardedSpan("Šampon, ne vegansko", VEGAN, "vegan")).toBeNull();
    expect(guardedSpan("niso čisto vegansko", VEGAN, "vegan")).toBeNull();
  });
});
