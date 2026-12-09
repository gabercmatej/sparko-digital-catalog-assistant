import { describe, expect, it } from "vitest";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { brandLexicon, parseQuery } from "@/lib/search/parser";

// Review S8 W1 L2: a decimal beside a dairy word is a fat figure only with an explicit '%' or a fat word, and the
// dairy word must be a whole word ('sirup' is not 'sir').
describe("S8 review L2: the dairy decimal is not read as fat percent without '%' or a fat word", () => {
  const brands = brandLexicon(getCatalogRepository().listProducts());
  const parse = (text: string) => parseQuery(text, { brands });
  const percent = (text: string) => parse(text).terms.filter((t) => t.kind === "percent");

  it.each(["mleko do 1,5", "mleko za 1,5", "mleko pod 1,5", "mleko 3,5", "mleko 3,2", "mleko 2x 1,5", "sirup 0,7", "sirupa 0,7 m.m."])(
    "'%s' has no percent term",
    (text) => {
      expect(percent(text), text).toEqual([]);
    },
  );

  it("'mleko 2x 1,5' keeps its pack count", () => {
    expect(parse("mleko 2x 1,5").terms).toContainEqual(expect.objectContaining({ kind: "pack", count: 2 }));
  });

  it.each([
    ["mleko 3,5 €", { budgetCents: 350 }],
    ["mleko 3,5 eur", { budgetCents: 350 }],
    ["mleko do 1,5 €", { budgetCents: 150 }],
  ])("'%s' stays a price", (text, want) => {
    const q = parse(text);
    expect(q.budgetCents, text).toBe(want.budgetCents);
    expect(percent(text), text).toEqual([]);
  });

  it.each([
    ["mleko 1,5 l", 1500],
    ["sir 0,5 kg", 500],
  ])("'%s' stays a size", (text, base) => {
    expect(parse(text).terms, text).toContainEqual(expect.objectContaining({ kind: "size", base }));
    expect(percent(text), text).toEqual([]);
  });

  it.each(["mleko 3,50", "mleko 3.5"])("'%s' is not a percent and not a budget", (text) => {
    const q = parse(text);
    expect(percent(text), text).toEqual([]);
    expect(q.budgetCents, text).toBeNull();
  });

  it.each([
    ["mleko 3,5 %", 3.5],
    ["mleko 3,5 m.m.", 3.5],
    ["mleko 3,5 m. m.", 3.5],
    ["jogurt 1,5 mm", 1.5],
    ["skuta 0,5 % mascobe", 0.5],
    ["skuta 0,5 mascobe", 0.5],
    ["sir 45 %", 45],
  ])("'%s' is the fat percent", (text, value) => {
    expect(percent(text), text).toEqual([expect.objectContaining({ kind: "percent", value })]);
  });
});
