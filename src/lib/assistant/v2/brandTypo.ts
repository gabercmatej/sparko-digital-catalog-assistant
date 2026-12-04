/**
 * Brand typos the search parser does not correct (R4-2): »Imate cokolado lint?« — »lint« is 4 letters and one edit from
 * both »Lindt« and »Lino« (Lino Lada), so the parser leaves it a plain word and the fuzzy ranker silently answers with
 * Lino Lada. A user word that is not a catalog word but a near miss of exactly one catalog brand is read as that brand;
 * the caller re-runs the search with the brand spelled out, so the tool's own brand reading (and its »brand not
 * carried by any current row« flag) decides the answer. Pure and deterministic.
 */
import { brandLexicon } from "@/lib/search/parser";
import { editDistance, fold, stem, wordTokens } from "@/lib/search/normalize";
import { vocabulary } from "@/lib/search/suggest";
import type { Product } from "@/lib/types";

export type BrandIndex = { brands: string[]; words: Set<string>; stems: Set<string> };

const cache = new WeakMap<readonly Product[], BrandIndex>();

/** Folded brand / line names plus every catalog word (and its stem) of a product list. Cached per list. */
export function brandIndex(products: readonly Product[]): BrandIndex {
  let idx = cache.get(products);
  if (idx) return idx;
  const words = new Set(vocabulary(products).keys());
  idx = { brands: brandLexicon(products), words, stems: new Set([...words].map(stem)) };
  cache.set(products, idx);
  return idx;
}

/** `a` is `b` with letters left out (»lint« ⊂ »lindt«): a dropped letter is the commonest typo. */
function subsequence(a: string, b: string): boolean {
  let i = 0;
  for (const ch of b) if (ch === a[i]) i++;
  return i === a.length;
}

export type BrandTypo = { word: string; brand: string; query: string };

/**
 * The one catalog brand a word of the query misspells, with the query re-spelled; null when no word is a typo or the
 * reading is ambiguous. A word qualifies when it has 4+ letters, is not a catalog word (nor shares a catalog word's
 * stem), shares the brand word's first letter and is within 1 edit (4–5 letters) or 2 edits (6+ letters) of it. Ties
 * prefer a dropped-letter typo; a tie that remains is no reading.
 */
export function brandTypo(query: string, idx: BrandIndex): BrandTypo | null {
  const tokens = wordTokens(fold(query));
  type Cand = { word: string; brand: string; d: number; sub: boolean };
  let best: Cand[] = [];
  const better = (a: Cand, b: Cand) => a.d - b.d || Number(b.sub) - Number(a.sub);
  for (const w of tokens) {
    if (w.length < 4 || /\d/.test(w) || idx.words.has(w) || idx.stems.has(stem(w))) continue;
    const max = w.length >= 6 ? 2 : 1;
    for (const brand of idx.brands) {
      for (const bw of brand.split(" ")) {
        if (bw.length < 4 || bw[0] !== w[0] || bw === w) continue;
        const d = editDistance(w, bw, max);
        if (d > max) continue;
        const c: Cand = { word: w, brand, d, sub: subsequence(w, bw) };
        if (!best.length || better(c, best[0]) < 0) best = [c];
        else if (better(c, best[0]) === 0 && !best.some((x) => x.brand === brand)) best.push(c);
      }
    }
  }
  if (best.length !== 1) return null;
  const { word, brand } = best[0];
  return { word, brand, query: query.replace(/[\p{L}\d]+/gu, (m) => (fold(m) === word ? brand : m)) };
}
