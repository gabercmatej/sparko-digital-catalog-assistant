import { describe, expect, it } from "vitest";
import catalog from "@/data/catalog.json";
import historical from "@/data/historical.json";
import sources from "@/data/catalog-sources.json";
import { allKnowledge, getKnowledge, knowledgeStats, valueOf, type KnowledgeField, type Provenance } from "@/lib/catalog/knowledge";
import { buildKnowledge, fieldText, packFromText, serializeKnowledge, type SrcData, type SrcProduct, type SrcSources } from "../../scripts/catalog/build-knowledge";
import fs from "node:fs";
import path from "node:path";

const cat = catalog as unknown as SrcData;
const his = historical as unknown as SrcData;
const src = sources as unknown as SrcSources;

const products = new Map<string, SrcProduct>();
const quoteOf = new Map<string, string | null>();
for (const data of [cat, his]) {
  const offerByProduct = new Map<string, string>();
  for (const o of data.offers) if (!offerByProduct.has(o.productId)) offerByProduct.set(o.productId, o.id);
  for (const p of data.products) {
    products.set(p.id, p);
    const oid = offerByProduct.get(p.id);
    quoteOf.set(p.id, (oid && src.offers[oid]?.sourceQuote) || null);
  }
}
const K = allKnowledge();
const total = products.size;

function allProvenance(id: string): Provenance[] {
  const k = K[id];
  const out: Provenance[] = [];
  const add = (a: unknown) => {
    if (a && a !== "unavailable") out.push(...(a as { provenance: Provenance[] }).provenance);
  };
  [k.department, k.category, k.subType, k.brand, k.line, k.variants, k.fatPercent, k.alcoholPercent, k.pack, k.multipack, k.unitPriceBasis].forEach(add);
  Object.values(k.diet).forEach(add);
  return out;
}

describe("product knowledge invariants", () => {
  it("covers every catalog and historical product", () => {
    expect(total).toBeGreaterThan(800);
    for (const id of products.keys()) expect(K[id], id).toBeDefined();
    expect(Object.keys(K).length).toBe(total);
    expect(knowledgeStats().products).toBe(total);
  });

  it("every provenance span is an exact substring of its field text", () => {
    for (const id of products.keys()) {
      for (const pr of allProvenance(id)) {
        const text = fieldText(products.get(id)!, quoteOf.get(id)!, pr.field as KnowledgeField);
        expect(text.includes(pr.span), `${id} ${pr.field} "${pr.span}" (${pr.rule})`).toBe(true);
      }
    }
  });

  it("known values always carry provenance, unknowns are the string unavailable", () => {
    for (const id of products.keys()) {
      const k = K[id];
      for (const a of [k.department, k.category, k.subType, k.brand, k.line, k.fatPercent, k.alcoholPercent, k.pack, k.multipack, k.unitPriceBasis]) {
        if (a !== "unavailable") expect(a.provenance.length, id).toBeGreaterThan(0);
      }
      for (const v of k.variants.value) expect(k.variants.provenance.length, id + v).toBeGreaterThan(0);
    }
  });

  it("pack totals are consistent", () => {
    for (const id of products.keys()) {
      const p = valueOf(K[id].pack);
      if (!p) continue;
      expect(p.count).toBeGreaterThan(0);
      expect(Math.abs(p.total - p.count * p.unitAmount)).toBeLessThan(1e-3 * Math.max(1, p.total));
      if (p.range) expect(p.range[0]).toBeLessThanOrEqual(p.range[1]);
    }
  });

  it("meets coverage minimums", () => {
    const c = knowledgeStats().coverage;
    expect(c.department).toBe(total);
    expect(c.pack).toBeGreaterThanOrEqual(Math.floor(total * 0.9));
    expect(c.subType).toBeGreaterThanOrEqual(Math.floor(total * 0.9));
    expect(c.headTokens).toBeGreaterThanOrEqual(Math.floor(total * 0.9));
    expect(c.brand).toBeGreaterThanOrEqual(Math.floor(total * 0.7));
  });

  // S7: this project reads the pinned v3.1 fixture (@/data alias), so it compares against the FIXTURE knowledge file.
  // The live src/data gate is tests/current/catalog-knowledge.test.ts.
  it("committed fixture JSON is up to date with a rebuild", () => {
    const rebuilt = serializeKnowledge(buildKnowledge(cat, his, src));
    // Line endings only: a checkout with core.autocrlf=true writes CRLF; the content must match byte for byte otherwise.
    const onDisk = fs.readFileSync(path.join(process.cwd(), "tests", "fixtures", "datasets", "v3.1", "product-knowledge.json"), "utf8").replace(/\r\n/g, "\n");
    expect(onDisk).toBe(rebuilt);
  });
});

describe("pack grammar", () => {
  it("parses the printed variants", () => {
    expect(packFromText("4 × 1,5 l")!.info).toMatchObject({ unit: "ml", count: 4, unitAmount: 1500, total: 6000 });
    expect(packFromText("0,33 l")!.info).toMatchObject({ unit: "ml", total: 330, count: 1 });
    expect(packFromText("500 g")!.info).toMatchObject({ unit: "g", total: 500 });
    expect(packFromText("1,5 kg")!.info.total).toBe(1500);
    expect(packFromText("od 275 do 300 g")!.info).toMatchObject({ approx: true, range: [275, 300] });
    expect(packFromText("60 g ali 75 g")!.info).toMatchObject({ approx: true, range: [60, 75] });
    expect(packFromText("10/1")!.info).toMatchObject({ unit: "kos", count: 10 });
    expect(packFromText("različna pakiranja")).toBeNull();
  });
});

describe("spot checks", () => {
  const byId = (id: string) => getKnowledge(id)!;
  it("milk", () => {
    const k = byId("sveze-mleko-spar-3-5-pet-1l-4426");
    expect(valueOf(k.subType)).toBe("mleko");
    expect(valueOf(k.fatPercent)).toBe(3.5);
    expect(valueOf(k.pack)).toMatchObject({ unit: "ml", total: 1000 });
    expect(valueOf(k.unitPriceBasis)).toBe("l");
    expect(valueOf(k.department)).toBe("food");
  });
  it("multipack water", () => {
    const k = byId("jamnica-mineralna-gazirana-4x1-5l-4426");
    expect(valueOf(k.subType)).toBe("voda");
    expect(valueOf(k.multipack)).toBe(true);
    expect(valueOf(k.pack)).toMatchObject({ count: 4, unitAmount: 1500, total: 6000 });
    expect(valueOf(k.department)).toBe("drinks");
  });
  it("alcohol free beer", () => {
    const k = byId("budweiser-brezalkoholno-pivo-05l-4426");
    expect(valueOf(k.subType)).toBe("pivo");
    expect(k.variants.value).toContain("brezalkoholno");
    expect(k.diet.alcohol_free).toBeDefined();
    expect(valueOf(k.alcoholPercent)).toBe(0);
  });
  it("zero cola", () => {
    const k = byId("s-budget-cola-zero-4326");
    expect(valueOf(k.subType)).toBe("cola");
    expect(k.variants.value).toEqual(expect.arrayContaining(["zero", "brez_sladkorja"]));
    expect(k.diet.sugar_free).toBeDefined();
  });
  it("lactose free dessert", () => {
    const k = byId("mlecni-desert-pustotnik-4326");
    expect(valueOf(k.subType)).toBe("desert");
    expect(k.diet.lactose_free).toBeDefined();
    expect(k.diet.vegan).toBeUndefined();
  });
  it("range pack", () => {
    const k = byId("keksi-domacica-original-temna-multigrain-4426");
    expect(valueOf(k.subType)).toBe("keks");
    expect(valueOf(k.pack)).toMatchObject({ approx: true, range: [275, 300] });
  });
  it("pieces and eggs", () => {
    const k = byId("jajca-izpod-kamniskih-planin-jata-emona-18-4426");
    expect(valueOf(k.subType)).toBe("jajce");
    expect(valueOf(k.pack)).toMatchObject({ unit: "kos", count: 18 });
    expect(valueOf(k.unitPriceBasis)).toBe("kos");
  });
  it("toilet paper in N/1", () => {
    const k = byId("paloma-deluxe-toaletni-papir-10-1-4426");
    expect(valueOf(k.pack)).toMatchObject({ unit: "kos", count: 10 });
    expect(valueOf(k.multipack)).toBe(true);
  });
  it("mixed alternative pack with unknown units stays unavailable", () => {
    expect(getKnowledge("finish-tablete-ultimate-plus-72-4426")!.pack).toBe("unavailable");
  });
  it("sour milk fat and head", () => {
    const k = byId("kislo-mleko-zelene-doline-3-2-180g-4426");
    expect(valueOf(k.fatPercent)).toBe(3.2);
    expect(valueOf(k.subType)).toBe("mleko");
    expect(k.headTokens).toContain("mleko");
  });
  it("diet flags are never inferred without wording", () => {
    const k = byId("sveze-mleko-spar-3-5-pet-1l-4426");
    expect(Object.keys(k.diet)).toHaveLength(0);
  });
  it("brand and pack of two alternatives", () => {
    const k = byId("jaffa-kolac-brownie-pomaranca-4426");
    expect(valueOf(k.pack)).toMatchObject({ range: [60, 75] });
  });
  it("unknown product id returns null", () => {
    expect(getKnowledge("nonexistent")).toBeNull();
  });
  it("sub-type is folded (no diacritics)", () => {
    for (const k of Object.values(K)) {
      const v = valueOf(k.subType);
      if (v) expect(v).toMatch(/^[a-z0-9]+$/);
    }
  });
  it("unit price basis matches pack unit", () => {
    for (const k of Object.values(K)) {
      const p = valueOf(k.pack);
      if (!p) continue;
      expect(valueOf(k.unitPriceBasis)).toBe(p.unit === "g" ? "kg" : p.unit === "ml" ? "l" : "kos");
    }
  });
});
