// R2 (search for absent queries), Lead 3: the dev probe set of ./search-absent-probes.cases.ts through the production
// search tool on the live dataset (current project, 7. 12. 2026), plus unit tests of the mechanisms (prefix vs inflection, head vs modifier, short-token fuzzy).
// Deterministic: no network, no LLM. Prints per-class metrics (Wilson 95 % CI) for the sprint report.
import { describe, expect, it } from "vitest";
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import { chatRepository } from "@/lib/assistant/v2/retention";
import { createCatalogTools } from "@/lib/assistant/v2/tools";
import type { SearchData, SearchResult } from "@/lib/assistant/v2/tools/searchProducts";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { headStemsOf, isInflectionOf } from "@/lib/search/ranker";
import { PROBES } from "./search-probe.cases";
import { ABSENT_PROBES, DEV_AS_OF, devFold, PRESENT_PROBES, type AbsentClass } from "./search-absent-probes.cases";

const search = createCatalogTools().find((t) => t.name === "search_products")!;
const ctx: ToolContext = { userId: "u", conversationId: "c", turnId: "t", asOf: DEV_AS_OF, spPlus: false, savedProductIds: [] };
const products = () => chatRepository(getCatalogRepository()).listProducts();

async function run(query: string): Promise<{ data: SearchData; rows: SearchResult[] }> {
  const parsed = search.parse({ query, limit: 10, offset: 0 });
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  const out = await search.run(parsed.value, ctx);
  if (!out.ok) throw new Error(`search failed: ${query}: ${JSON.stringify(out)}`);
  const data = out.data as SearchData;
  return { data, rows: [...data.results, ...(data.over_budget?.results ?? [])] };
}

/** Wilson score interval, 95 %. */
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

/** Violations of the R2 contract on one response (empty = consistent). */
function contractViolations(data: SearchData, rows: SearchResult[]): string[] {
  const v: string[] = [];
  for (const r of rows) {
    const m = r.match;
    if (m.confident && (m.relation !== "full" || m.weak_terms.length || m.fuzzy.length || m.unmatched.length))
      v.push(`confident row not fully matched: ${r.name} ${JSON.stringify(m)}`);
    if (!m.confident && m.relation === "full") v.push(`relation full without confident: ${r.name}`);
  }
  const anyConfident = rows.some((r) => r.match.confident);
  const expected = rows.length === 0 ? "none" : anyConfident ? "full" : rows.every((r) => r.match.relation === "fuzzy") ? "fuzzy" : "partial";
  if (data.match_quality !== expected) v.push(`match_quality ${data.match_quality}, expected ${expected}`);
  const flagged = data.match_quality === "partial" || data.match_quality === "fuzzy";
  if (flagged !== data.unsatisfied_terms.length > 0) v.push(`unsatisfied_terms ${JSON.stringify(data.unsatisfied_terms)} with ${data.match_quality}`);
  return v;
}

describe("R2 dev probes: validity", () => {
  it("has at least 60 absent probes over every class and about 20 present probes", () => {
    expect(ABSENT_PROBES.length).toBeGreaterThanOrEqual(60);
    expect(PRESENT_PROBES.length).toBeGreaterThanOrEqual(20);
    for (const cls of ["a", "b", "c", "d", "plain", "variant"] as AbsentClass[]) expect(ABSENT_PROBES.some((p) => p.cls === cls)).toBe(true);
    expect(new Set(ABSENT_PROBES.map((p) => p.query)).size).toBe(ABSENT_PROBES.length);
  });

  it("every absent probe is verified absent: no chat-facing product IS the thing asked for", async () => {
    const names = (await products()).map((p) => devFold(p.name));
    const present = ABSENT_PROBES.flatMap((p) => names.filter((n) => p.exists.test(n)).map((n) => `${p.query} → ${n}`));
    expect(present).toEqual([]);
  });

  it("every present probe has a relevant product in the catalogs", async () => {
    const names = (await products()).map((p) => devFold(p.name));
    expect(PRESENT_PROBES.filter((p) => !names.some((n) => p.relevant.test(n))).map((p) => p.query)).toEqual([]);
  });
});

describe("R2 dev probes: absent queries are never answered confidently", () => {
  it("0 confident rows, consistent top-level signal, per-class metrics", async () => {
    const byClass = new Map<AbsentClass, { n: number; any: number; confident: number; consistent: number }>();
    const wrong: string[] = [];
    const inconsistent: string[] = [];
    for (const p of ABSENT_PROBES) {
      const { data, rows } = await run(p.query);
      const s = byClass.get(p.cls) ?? { n: 0, any: 0, confident: 0, consistent: 0 };
      s.n++;
      if (rows.length) s.any++;
      const conf = rows.filter((r) => r.match.confident);
      if (conf.length) {
        s.confident++;
        wrong.push(`${p.query} → ${conf.map((r) => r.name).join(" | ")}`);
      }
      const v = contractViolations(data, rows);
      if (v.length) inconsistent.push(`${p.query}: ${v.join("; ")}`);
      else s.consistent++;
      if (data.match_quality === "full") wrong.push(`${p.query}: match_quality full`);
      byClass.set(p.cls, s);
    }
    const lines = [...byClass].map(
      ([cls, s]) => `  ${cls.padEnd(7)} n=${s.n}  any-result ${pct(s.any, s.n)}  confident-unflagged ${pct(s.confident, s.n)}  signal-consistent ${pct(s.consistent, s.n)}`,
    );
    const tot = [...byClass.values()].reduce((t, s) => ({ n: t.n + s.n, any: t.any + s.any, confident: t.confident + s.confident, consistent: t.consistent + s.consistent }), { n: 0, any: 0, confident: 0, consistent: 0 });
    lines.push(`  ALL     n=${tot.n}  any-result ${pct(tot.any, tot.n)}  confident-unflagged ${pct(tot.confident, tot.n)}  signal-consistent ${pct(tot.consistent, tot.n)}`);
    console.log(`R2 absent dev probes (Wilson 95 % CI):\n${lines.join("\n")}`);
    expect(wrong).toEqual([]);
    expect(inconsistent).toEqual([]);
  });

  it("present colloquial / typo probes keep a relevant row in the top 5", async () => {
    let confidentRelevant = 0;
    const missing: string[] = [];
    for (const p of PRESENT_PROBES) {
      const { data } = await run(p.query);
      const top = data.results.slice(0, 5).filter((r) => p.relevant.test(devFold(r.name)));
      if (top.length === 0) missing.push(`${p.query} → ${data.results.slice(0, 5).map((r) => r.name).join(" | ")}`);
      if (top.some((r) => r.match.confident)) confidentRelevant++;
    }
    console.log(`R2 present dev probes: relevant@5 ${pct(PRESENT_PROBES.length - missing.length, PRESENT_PROBES.length)}, confident relevant@5 ${pct(confidentRelevant, PRESENT_PROBES.length)}`);
    expect(missing).toEqual([]);
  });
});

describe("R2 contract invariant over every probe response", () => {
  it("confident rows match every content term; a non-empty response without a full match carries the signal", async () => {
    const queries = [...new Set([...PROBES.map((p) => p.query), ...ABSENT_PROBES.map((p) => p.query), ...PRESENT_PROBES.map((p) => p.query)])];
    const violations: string[] = [];
    for (const q of queries) {
      const { data, rows } = await run(q);
      for (const v of contractViolations(data, rows)) violations.push(`${q}: ${v}`);
    }
    expect(queries.length).toBeGreaterThan(300);
    expect(violations).toEqual([]);
  });
});

describe("R2 (a) prefix vs inflection", () => {
  it("accepts inflection endings and (for 5+ letter bases) meaning-keeping derivations", () => {
    expect(isInflectionOf("mlek", "mlek")).toBe(true);
    expect(isInflectionOf("jogurt", "jogurta")).toBe(true);
    expect(isInflectionOf("sir", "sirom")).toBe(true);
    expect(isInflectionOf("jagod", "jagodn")).toBe(true);
    expect(isInflectionOf("kokos", "kokosov")).toBe(true);
  });

  it("rejects a bare prefix of a different word", () => {
    expect(isInflectionOf("mak", "makaron")).toBe(false);
    expect(isInflectionOf("sol", "solat")).toBe(false);
    expect(isInflectionOf("rum", "rumen")).toBe(false);
    expect(isInflectionOf("hren", "hrenovk")).toBe(false);
    expect(isInflectionOf("mak", "pak")).toBe(false);
  });

  it("derivations only for long bases, and not when disabled", () => {
    expect(isInflectionOf("lan", "lansk")).toBe(false);
    expect(isInflectionOf("sir", "sirn")).toBe(false);
    expect(isInflectionOf("jagod", "jagodn", false)).toBe(false);
  });

  it("'mak' does not answer with makaroni; the swap typo 'mlkeo' is a flagged fuzzy guess", async () => {
    const mak = await run("mak");
    expect(mak.rows.filter((r) => /makaron/i.test(r.name) && r.match.confident)).toEqual([]);
    const mlkeo = await run("mlkeo");
    expect(mlkeo.data.match_quality).toBe("fuzzy");
    expect(mlkeo.rows.some((r) => /mlek/i.test(devFold(r.name)))).toBe(true);
  });
});

describe("R2 (b) head noun vs modifier", () => {
  const find = async (name: string) => {
    const p = (await products()).find((x) => x.name === name);
    if (!p) throw new Error(`fixture product missing: ${name}`);
    return p;
  };

  it.each([
    ["Sirup jabolko & cimet", "sirup", "cimet"],
    ["Bio lešnikov namaz", "namaz", "lesnik"],
    ["Višnjeva torta", "tort", "visnj"],
    ["Kokošja pašteta junior", "pastet", "kokos"],
    ["Chefova torta cheesecake mango", "tort", "mango"],
  ])("%s: head %s, not the modifier %s", async (name, head, modifier) => {
    const heads = headStemsOf(await find(name));
    expect(heads.some((h) => h.startsWith(head))).toBe(true);
    expect(heads.some((h) => h.startsWith(modifier))).toBe(false);
  });

  it("an adjective in front of another noun does not make the row that kind (pasja uta is no pasja igrača)", async () => {
    const { data, rows } = await run("pasja igrača");
    expect(rows.some((r) => r.match.confident)).toBe(false);
    expect(data.match_quality).toBe("partial");
    expect(data.unsatisfied_terms).toContain("pasja");
  });

  it("adjective + noun stays a full match when the row is that noun", async () => {
    for (const q of ["temno pivo", "kozji sir", "plišasti medved", "energijski napitek"]) {
      expect((await run(q)).data.match_quality, q).toBe("full");
    }
  });

  it("'brez X' and flavour words are flagged, not confident", async () => {
    for (const q of ["kava brez kofeina", "cimet", "mango", "višnje"]) {
      const { data, rows } = await run(q);
      expect(rows.some((r) => r.match.confident), q).toBe(false);
      expect(data.unsatisfied_terms.length, q).toBeGreaterThan(0);
    }
  });
});

describe("R2 (c) multi-word queries list the unsatisfied words", () => {
  it.each([
    ["kozje mleko", "kozje"],
    ["temna čokolada z mandlji", "mandlji"],
    ["rjavi riž", "rjavi"],
  ])("%s → partial, unsatisfied %s", async (q, word) => {
    const { data } = await run(q);
    expect(data.match_quality).toBe("partial");
    expect(data.unsatisfied_terms).toContain(word);
  });
});

describe("R2 (d) no fuzzy junk on short tokens", () => {
  it.each(["grah", "lint", "dren", "bob", "gos"])("%s → not in catalog", async (q) => {
    const { data, rows } = await run(q);
    expect(rows).toEqual([]);
    expect(data.match_quality).toBe("none");
  });

  it("a short typo next to a strong word still finds the intended product", async () => {
    const { rows } = await run("čokolada lint");
    expect(rows.some((r) => /cokolad/.test(devFold(r.name)))).toBe(true);
  });
});
