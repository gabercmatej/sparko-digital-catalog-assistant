// S9 A4-07: "NOVO" is shown only for a badge printed in the leaflet; a demo_editorial pick never counts as new.
import { afterEach, describe, expect, it } from "vitest";
import { hasPrintedNewBadge, newProducts, products } from "@/lib/catalog";
import type { Product } from "@/lib/types";

const added: Product[] = [];
afterEach(() => {
  for (const p of added.splice(0)) products.splice(products.indexOf(p), 1);
});

describe("isNew consumers check newSource (A4-07)", () => {
  it("hasPrintedNewBadge is true only for a printed badge", () => {
    expect(hasPrintedNewBadge({ isNew: true, newSource: "printed_badge" })).toBe(true);
    expect(hasPrintedNewBadge({ isNew: true, newSource: "demo_editorial" })).toBe(false);
    expect(hasPrintedNewBadge({ isNew: false, newSource: null })).toBe(false);
  });

  it("a demo_editorial product in the current catalog is absent from newProducts()", () => {
    const base = products.find((p) => hasPrintedNewBadge(p))!;
    expect(base).toBeDefined();
    const demo: Product = { ...base, id: `${base.id}-a407-demo`, newSource: "demo_editorial" };
    products.push(demo);
    added.push(demo);
    const ids = newProducts().map((p) => p.id);
    expect(ids).not.toContain(demo.id);
    expect(ids).toContain(base.id);
  });

  it("with today's data newProducts() equals every isNew product (all printed badges)", () => {
    expect(newProducts().map((p) => p.id)).toEqual(products.filter((p) => p.isNew).map((p) => p.id));
  });
});
