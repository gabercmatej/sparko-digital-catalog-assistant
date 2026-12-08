// R2 confidence audit (review findings H6 / H7 / L2): how often search_products marks a row confident although it is
// not the named kind ("voda" → a perfume) or does not satisfy a "brez X" constraint ("pivo brez alkohola" → a lager).
// The queries are generated from the live data, not hand-picked: every knowledge sub-type lemma as a bare query, and
// "<kind> brez <X>" for every printed free-from wording of the catalog. The judge is independent of the ranker:
//  - kind: a confident row's knowledge sub-type equals the queried lemma (diminutive forms agree) and its department
//    is a department of the plain kind (products whose name STARTS with the lemma, else the products of the category
//    the word names, else every product of that sub-type: no shift detectable);
//  - "brez X": the product prints a free-from wording for X in its name / descriptor (not in search aliases) or carries
//    the knowledge diet flag whose printed span names X.
//    A genus word ("meso", "ribe", "sadje": see isGenus) is satisfied by any product of its category.
// Deterministic: no network, no LLM. Prints the rates (Wilson 95 % CI) for the sprint report.
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { chatRepository } from "@/lib/assistant/v2/retention";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import type { SearchData, SearchResult } from "@/lib/assistant/v2/tools/searchProducts";
import { allKnowledge, getKnowledge, valueOf, type DietFlag } from "@/lib/catalog/knowledge";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { CATEGORY_WORDS, SYNONYMS, diminutiveBases, fold, stem, wordTokens } from "@/lib/search/normalize";
import type { Product } from "@/lib/types";
import { DEV_AS_OF } from "./search-absent-probes.cases";

const search = createCatalogTools().find((t) => t.name === "search_products")!;
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: DEV_AS_OF, spPlus: false, savedProductIds: [] };
const products = () => chatRepository(getCatalogRepository()).listProducts();
const byId = async () => new Map((await products()).map((p) => [p.id, p]));
let byIdMemo: Map<string, Product> | null = null;
const byIdCached = async () => (byIdMemo ??= await byId());

/** Every row (all pages) of one query. */
async function runAll(query: string): Promise<{ data: SearchData; rows: SearchResult[] }> {
  const rows: SearchResult[] = [];
  let first: SearchData | null = null;
  for (let offset = 0; offset <= 200; offset += 20) {
    const parsed = search.parse({ query, limit: 20, offset });
    if (!parsed.ok) throw new Error(`parse failed: ${query}`);
    const out = await search.run(parsed.value, ctx);
    if (!out.ok) throw new Error(`search failed: ${query}`);
    const data = out.data as SearchData;
    first ??= data;
    rows.push(...data.results, ...(offset === 0 ? (data.over_budget ?? []) : []));
    if (data.results.length < 20) break;
  }
  return { data: first!, rows };
}

function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.96;
  const p = k / n;
  const den = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}
const pct = (k: number, n: number) => {
  const [lo, hi] = wilson(k, n);
  return `${k}/${n} = ${((100 * k) / Math.max(n, 1)).toFixed(1)} % [${(100 * lo).toFixed(1)}–${(100 * hi).toFixed(1)}]`;
};

const subTypeOf = (id: string) => {
  const k = getKnowledge(id);
  return k ? valueOf(k.subType) : null;
};
const departmentOf = (id: string) => {
  const k = getKnowledge(id);
  return k ? valueOf(k.department) : null;
};
/** Stems of one lemma and its diminutive bases ("rogljicek" ~ "rogljic"). */
const forms = (word: string) => {
  const s = stem(fold(word));
  return new Set([s, ...diminutiveBases(s)]);
};
/** Stem forms of the search lexicon's synonyms of one lemma ("keks" ~ "piškot", "kokice" ~ "pokovka"). */
const synonymForms = (word: string) => {
  const syn = SYNONYMS[fold(word)] ?? SYNONYMS[stem(fold(word))] ?? [];
  return new Set(syn.flatMap((w) => [...forms(w)]));
};
const overlaps = (x: Set<string>, y: Set<string>) => [...y].some((f) => x.has(f));
/**
 * Same kind: the lemmas agree up to diminutives, or the SAME lexicon the search uses (SYNONYMS, either direction)
 * declares them synonyms. AUDIT_OLD_JUDGE=1 turns the synonym rule off (the judge of the first R2 audit) so a ranker
 * change can be measured against both judges.
 */
const sameKind = (a: string, b: string) => {
  if (overlaps(forms(a), forms(b))) return true;
  if (process.env.AUDIT_OLD_JUDGE) return false;
  return overlaps(synonymForms(a), forms(b)) || overlaps(synonymForms(b), forms(a));
};

/** Departments of the plain kind named by `lemma` (see the header). */
function plainDepartments(lemma: string, all: readonly Product[]): Set<string> {
  const ofKind = all.filter((p) => {
    const sub = subTypeOf(p.id);
    return sub !== null && sameKind(sub, lemma);
  });
  const lead = ofKind.filter((p) => {
    const first = wordTokens(fold(p.name))[0];
    return first !== undefined && sameKind(first, lemma);
  });
  const category = CATEGORY_WORDS[stem(fold(lemma))];
  const inCategory = category ? ofKind.filter((p) => p.categories.includes(category)) : [];
  const basis = lead.length > 0 ? lead : inCategory.length > 0 ? inCategory : ofKind;
  return new Set(basis.map((p) => departmentOf(p.id) ?? "?"));
}

/**
 * Genus words: a category word whose category is mostly OTHER kinds ("meso" → piščančje prsi, mleto meso, salama), so
 * any member of the category is that kind. Data-derived: under half of the category's products (of known sub-type)
 * have the word's own sub-type and they span at least three sub-types. "sir", "pivo", "voda" are kinds, not genera.
 */
function isGenus(lemma: string, all: readonly Product[]): string | null {
  const category = CATEGORY_WORDS[stem(fold(lemma))] ?? CATEGORY_WORDS[fold(lemma)];
  if (!category) return null;
  const subs = all.filter((p) => p.categories.includes(category)).map((p) => subTypeOf(p.id)).filter((s): s is string => s !== null);
  if (subs.length === 0) return null;
  const own = subs.filter((s) => sameKind(s, lemma)).length;
  return own / subs.length < 0.5 && new Set(subs).size >= 3 ? category : null;
}

/** Bare kind queries: every sub-type lemma with at least two products (one product is no kind to confuse). */
function kindQueries(): string[] {
  const counts = new Map<string, number>();
  for (const k of Object.values(allKnowledge())) {
    const sub = valueOf(k.subType);
    if (sub && /^[a-z]{3,}$/.test(sub)) counts.set(sub, (counts.get(sub) ?? 0) + 1);
  }
  return [...counts].filter(([, n]) => n >= 2).map(([s]) => s).sort();
}

/** Free-from words ("alkohola", "laktoze") printed after "brez" in a name / descriptor, or in a diet flag's span. */
const FREE_FROM: { word: string; flag: DietFlag | null }[] = [
  { word: "alkohola", flag: "alcohol_free" },
  { word: "laktoze", flag: "lactose_free" },
  { word: "glutena", flag: "gluten_free" },
  { word: "sladkorja", flag: "sugar_free" },
];

/** Independent "brez X" judge: printed free-from wording for X (name / descriptor) or the diet flag for X. */
function freeFromEvidence(p: Product, word: string, flag: DietFlag | null): boolean {
  const k = getKnowledge(p.id);
  if (flag && k?.diet[flag]) return true;
  const x = stem(word);
  for (const text of [p.name, p.descriptor ?? ""]) {
    const toks = wordTokens(fold(text));
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].startsWith("brez") && toks[i].length > 4 && stem(toks[i].slice(4)).startsWith(x.slice(0, 5))) return true;
      if (toks[i] !== "brez") continue;
      if (toks.slice(i + 1, i + 3).some((t) => stem(t) === x)) return true;
    }
  }
  return false;
}

type Audit = { queries: number; confident: number; falseConfident: number; examples: string[] };

async function auditKinds(): Promise<Audit> {
  const all = await products();
  const audit: Audit = { queries: 0, confident: 0, falseConfident: 0, examples: [] };
  for (const lemma of kindQueries()) {
    const plain = plainDepartments(lemma, all);
    const genus = isGenus(lemma, all);
    const { rows } = await runAll(lemma);
    audit.queries++;
    for (const r of rows.filter((x) => x.match.confident)) {
      audit.confident++;
      const sub = subTypeOf(r.product_id);
      const heads = getKnowledge(r.product_id)?.headTokens ?? [];
      const member = genus !== null && (await byIdCached()).get(r.product_id)!.categories.includes(genus);
      const ok = member || (sub !== null ? sameKind(sub, lemma) : false) || heads.some((h) => sameKind(h, lemma));
      const okDept = member || plain.has(departmentOf(r.product_id) ?? "?");
      if (!ok || !okDept) {
        audit.falseConfident++;
        if (audit.examples.length < (process.env.AUDIT_ALL ? 1e6 : 40)) audit.examples.push(`${lemma} → ${r.name} [${sub}/${departmentOf(r.product_id)}]`);
      }
    }
  }
  return audit;
}

async function auditFreeFrom(): Promise<Audit> {
  const map = await byId();
  const audit: Audit = { queries: 0, confident: 0, falseConfident: 0, examples: [] };
  const kinds = kindQueries();
  for (const { word, flag } of FREE_FROM) {
    for (const lemma of kinds) {
      const query = `${lemma} brez ${word}`;
      const { rows } = await runAll(query);
      audit.queries++;
      for (const r of rows.filter((x) => x.match.confident)) {
        audit.confident++;
        if (!freeFromEvidence(map.get(r.product_id)!, word, flag)) {
          audit.falseConfident++;
          if (audit.examples.length < (process.env.AUDIT_ALL ? 1e6 : 40)) audit.examples.push(`${query} → ${r.name}`);
        }
      }
    }
  }
  return audit;
}

describe("R2 confidence audit (data-generated queries)", () => {
  it("bare kind queries: a confident row is the named kind in its plain department", async () => {
    const a = await auditKinds();
    console.log(`[confidence-audit] kind queries=${a.queries} false-confident ${pct(a.falseConfident, a.confident)}`);
    for (const ex of a.examples) console.log(`  ${ex}`);
    expect(a.queries).toBeGreaterThan(50);
    // Before H7: 274/1014 = 27.0 %. After: 29/743 = 3.9 % (Wilson 95 % [2.7, 5.5]); the rest is judge noise
    // (coordination, knowledge head tokens, "žar" / "meso" as genus words).
    expect(a.falseConfident / Math.max(a.confident, 1)).toBeLessThanOrEqual(0.06);
  }, 300_000);

  it("'<kind> brez X' queries: a confident row prints (or is flagged) free of X", async () => {
    const a = await auditFreeFrom();
    console.log(`[confidence-audit] brez queries=${a.queries} false-confident ${pct(a.falseConfident, a.confident)}`);
    for (const ex of a.examples) console.log(`  ${ex}`);
    expect(a.queries).toBeGreaterThan(200);
    // Before H6: 49/64 = 76.6 %. After: 0/21. One slip in ~20 confident rows is the margin.
    expect(a.falseConfident / Math.max(a.confident, 1)).toBeLessThanOrEqual(0.05);
  }, 300_000);
});

describe("R2 reviewer cases", () => {
  const confident = async (query: string) => (await runAll(query)).rows.filter((r) => r.match.confident);
  it("'brez X': no confident row lacks printed evidence (alias-only claims are not evidence)", async () => {
    const map = await byIdCached();
    for (const { query, word, flag } of [
      { query: "pivo brez alkohola", word: "alkohola", flag: "alcohol_free" as const },
      { query: "sir brez laktoze", word: "laktoze", flag: "lactose_free" as const },
    ]) {
      const bad = (await confident(query)).filter((r) => !freeFromEvidence(map.get(r.product_id)!, word, flag));
      expect(bad.map((r) => r.name), query).toEqual([]);
    }
  }, 60_000);
  it("'voda' is never confidently a perfume (toaletna / parfumska voda)", async () => {
    const rows = await confident("voda");
    expect(rows.filter((r) => /toaletna voda|parfumska voda/i.test(r.name)).map((r) => r.name)).toEqual([]);
  }, 60_000);
  it("diminutive and base agree both ways (rogljič ~ rogljički)", async () => {
    for (const query of ["rogljič", "rogljički"]) {
      const rows = await confident(query);
      expect(rows.length, query).toBeGreaterThan(0);
      expect(rows.every((r) => /roglji/i.test(r.name)), query).toBe(true);
    }
  }, 60_000);
});
