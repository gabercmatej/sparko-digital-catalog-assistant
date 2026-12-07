/**
 * Retrieval hints for search results: a "did you mean" spelling suggestion built only from words printed in the
 * catalog, and a reason to ask the user a clarifying question. Both are derived deterministically from the parsed
 * query and the ranked hits; neither invents a product.
 */
import { editDistance, fold, stem } from "./normalize";
import type { ParsedQuery } from "./parser";
import type { SearchHit } from "./ranker";
import type { Product } from "@/lib/types";

export type Vocabulary = Map<string, { display: string; count: number }>;

const vocabCache = new WeakMap<readonly Product[], Vocabulary>();

/** Folded catalog words (name, brand, line, aliases; 3+ letters) → printed lower-case form and product count. */
export function vocabulary(products: readonly Product[]): Vocabulary {
  let v = vocabCache.get(products);
  if (v) return v;
  v = new Map();
  for (const p of products) {
    const seen = new Set<string>();
    for (const text of [p.name, p.brand ?? "", p.line ?? "", ...p.aliases]) {
      for (const raw of text.toLowerCase().split(/[^\p{L}]+/u)) {
        const f = fold(raw).replace(/[^a-z]/g, "");
        if (f.length < 3 || seen.has(f)) continue;
        seen.add(f);
        const e = v.get(f);
        if (e) e.count++;
        else v.set(f, { display: raw, count: 1 });
      }
    }
  }
  vocabCache.set(products, v);
  return v;
}

type WordTerm = Extract<ParsedQuery["terms"][number], { kind: "word" }>;
const words = (q: ParsedQuery): WordTerm[] => q.terms.filter((t): t is WordTerm => t.kind === "word");

/** Query words no hit matched exactly: found nothing, or matched only by typo tolerance. */
function weakWords(q: ParsedQuery, hits: readonly SearchHit[]): { missing: WordTerm[]; fuzzyOnly: WordTerm[] } {
  const missing: WordTerm[] = [];
  const fuzzyOnly: WordTerm[] = [];
  for (const t of words(q)) {
    const matching = hits.filter((h) => h.matched.includes(t.text));
    if (matching.length === 0) missing.push(t);
    else if (matching.every((h) => h.fuzzy.includes(t.text))) fuzzyOnly.push(t);
  }
  return { missing, fuzzyOnly };
}

/**
 * Closest catalog word: distance ≤ 1, ≤ 2 only for 9+ letters (a real word two edits from a catalog word, "špinača" /
 * "pijača", "radenska" / "radgonska", is not a typo); ties go to the word on more products.
 */
function closest(word: string, vocab: Vocabulary): string | null {
  if (word.length < 4) return null;
  const max = word.length >= 9 ? 2 : 1;
  let best: { w: string; d: number; n: number } | null = null;
  for (const [w, e] of vocab) {
    if (Math.abs(w.length - word.length) > max) continue;
    const d = editDistance(word, w, max);
    if (d === 0 || d > max) continue;
    if (!best || d < best.d || (d === best.d && e.count > best.n)) best = { w, d, n: e.count };
  }
  return best ? vocab.get(best.w)!.display : null;
}

/**
 * "Did you mean": the query with misspelt words replaced by the closest catalog word (or the dictionary word the parser
 * read it as). Null when no word looks misspelt. Dictionary words, brand words and words printed in the catalog are
 * never "corrected".
 */
export function didYouMean(q: ParsedQuery, hits: readonly SearchHit[], vocab: Vocabulary): string | null {
  const { missing, fuzzyOnly } = weakWords(q, hits);
  const fixes = new Map<string, string>();
  for (const t of words(q)) {
    if (t.correction) {
      fixes.set(t.text, t.correction);
      continue;
    }
    if (!missing.includes(t) && !fuzzyOnly.includes(t)) continue;
    if (t.noFuzzy || vocab.has(t.text)) continue;
    const fix = closest(t.text, vocab);
    // Another inflection of the same word ("toaletni" / "toaletna") is not a spelling fix.
    if (fix && fold(fix) !== t.text && stem(fold(fix)) !== t.stem) fixes.set(t.text, fix);
  }
  if (fixes.size === 0) return null;
  let changed = false;
  const out = fold(q.raw)
    .replace(/[^a-z0-9%,.€ ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const fix = fixes.get(w);
      if (fix) changed = true;
      return fix ?? w;
    })
    .join(" ");
  return changed ? out : null;
}

const nameWords = (p: Product) => new Set(fold(`${p.name} ${p.brand ?? ""} ${p.line ?? ""}`).split(/[^a-z0-9]+/));

/**
 * A synonym word that is also printed literally in other products' names, in a different top category: "jogi" reads
 * as yogurt (synonym) and as the "Jogi" bed sheets (literal). Same-category spellings (kola / cola) are not ambiguous.
 */
function splitsByMeaning(t: WordTerm, hits: readonly SearchHit[]): boolean {
  // Only real synonyms (jogi → jogurt); spelling variants (cola → kol) mean the same thing.
  const alts = t.alt.filter((a) => editDistance(a, t.stem, 1) > 1 && editDistance(a, t.text, 1) > 1);
  if (alts.length === 0 || !t.noFuzzy) return false;
  const literal = new Set<string>();
  const viaSynonym = new Set<string>();
  for (const h of hits) {
    if (!h.matched.includes(t.text)) continue;
    const ws = nameWords(h.product);
    const cat = h.product.categories[0] ?? "";
    if (ws.has(t.text)) literal.add(cat);
    // The synonym must be printed in the name too ("jogurt"), not a loose alias / typo match.
    else if ([...ws].some((w) => alts.some((a) => w.startsWith(a)))) viaSynonym.add(cat);
  }
  return literal.size > 0 && viaSynonym.size > 0 && [...literal].every((c) => !viaSynonym.has(c));
}

export type ClarificationReason = "ambiguous_word" | "fuzzy_only" | "partial_match" | "broad_query";
export type Clarification = { reason: ClarificationReason; terms: string[] };

/**
 * Why the answer should ask the user before choosing, or null. In priority order:
 * - ambiguous_word: a colloquial word is also a brand / line word ("jogi": yogurt or the Jogi bed linen);
 * - fuzzy_only: a word matched only by typo tolerance (the products shown are a guess at the word);
 * - partial_match: results match some words, but a content word matched nothing;
 * - broad_query: a broad category / occasion query with many results.
 */
export function clarificationFor(q: ParsedQuery, hits: readonly SearchHit[], opts: { broad: boolean; total: number }): Clarification | null {
  if (hits.length === 0) return null;
  const amb = words(q).filter((t) => t.ambiguous || splitsByMeaning(t, hits));
  if (amb.length) return { reason: "ambiguous_word", terms: amb.map((t) => t.text) };
  const { missing, fuzzyOnly } = weakWords(q, hits);
  if (fuzzyOnly.length) return { reason: "fuzzy_only", terms: fuzzyOnly.map((t) => t.text) };
  const content = missing.filter((t) => !t.modifier && !t.variant);
  if (content.length) return { reason: "partial_match", terms: content.map((t) => t.text) };
  if (opts.broad && opts.total >= 8) return { reason: "broad_query", terms: words(q).map((t) => t.text) };
  return null;
}
