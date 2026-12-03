/**
 * Ingredient resolution for price_basket: a free-text ingredient ("čebula", "mleto meso") becomes one catalog product
 * only when the product IS that ingredient — every content word of the query names the product (head phrase, curated
 * aliases, data category or synonym). A product that merely CONTAINS it ("Mavrična solata" for "korenje") or shares a
 * prefix ("torta" for "tortilje") is no match: the ingredient is reported missing, never silently substituted.
 */
import type { ToolContext } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository } from "@/lib/catalog/repository";
import { getKnowledge, valueOf } from "@/lib/catalog/knowledge";
import { CATEGORY_WORDS, fold, stem, STOPWORDS, SYNONYMS, wordTokens } from "@/lib/search/normalize";
import type { Product } from "@/lib/types";
import { searchProductsSpec } from "./searchProducts";

export type IngredientHit = "exact" | "derived";

/** Length of the common prefix of two words. */
function common(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * How one folded query word names one folded product word: "exact" for the same stem ("jajca" / "jajce"), "derived"
 * for a derivation of the same root ("riž" / "rižev": the word starts with the query stem; "piščanec" / "piščančji": a
 * shared prefix of at least 5 letters covering the stem up to two), else null. "tortilje" / "torte" share only "tort".
 */
export function wordHit(q: string, t: string): IngredientHit | null {
  if (q === t) return "exact";
  const qs = stem(q);
  const ts = stem(t);
  if (qs === ts) return "exact";
  if (qs.length >= 3 && t.startsWith(qs)) return "derived";
  const c = common(qs, t);
  return c >= 5 && c >= qs.length - 2 ? "derived" : null;
}

/** Content words of an ingredient query (folded, stopwords removed). */
export function ingredientWords(query: string): string[] {
  return wordTokens(fold(query)).filter((w) => !STOPWORDS.has(w));
}

function categoryOf(word: string): string | null {
  const st = stem(word);
  for (const key of [word, st]) if (CATEGORY_WORDS[key]) return CATEGORY_WORDS[key];
  return null;
}

/**
 * Whether the product is the ingredient: "exact" when every word names it exactly, "derived" when at least one word
 * only names it by derivation, null when any word does not name it at all.
 */
export function ingredientMatch(words: readonly string[], product: Product): IngredientHit | null {
  if (words.length === 0) return null;
  const k = getKnowledge(product.id);
  const head = k && k.headTokens.length > 0 ? k.headTokens : wordTokens(fold(product.name));
  const aliasTokens = product.aliases.flatMap((a) => wordTokens(fold(a)));
  const subType = k ? valueOf(k.subType) : null;
  const tokens = [...head, ...aliasTokens, ...(subType ? [subType] : [])];
  const cats = new Set([...product.categories, ...(k && valueOf(k.category) ? [valueOf(k.category)!] : [])]);
  let derived = false;
  for (const w of words) {
    let best: IngredientHit | null = null;
    for (const cand of [w, ...(SYNONYMS[w] ?? [])]) {
      for (const t of tokens) {
        const h = wordHit(cand, t);
        if (h === "exact") best = "exact";
        else if (h === "derived" && best === null) best = "derived";
        if (best === "exact") break;
      }
      if (best === "exact") break;
    }
    if (best === null) {
      const c = categoryOf(w);
      if (c && cats.has(c)) best = "exact";
    }
    if (best === null) return null;
    if (best === "derived") derived = true;
  }
  return derived ? "derived" : "exact";
}

export type IngredientResolution =
  | { ok: true; product: Product; match: IngredientHit; others: Product[] }
  | { ok: false; reason: "no_match" | "no_current_offer" };

const GROCERY = new Set(["food", "drinks", "alcohol"]);

/**
 * Resolve one ingredient query to the best current catalog product that IS the ingredient. Candidates come from
 * search_products (offers valid on ctx.asOf); among those that pass ingredientMatch, groceries beat non-food (a rice cooker is
 * never the rice), then a product whose sub-type IS a query word and whose head carries the query words
 * literally ("Riž carnaroli" over "Rižev narastek"), exact beats
 * derived, then search order. `others` = the remaining passing candidates (max 5).
 */
export async function resolveIngredient(query: string, ctx: ToolContext, repo: CatalogRepository): Promise<IngredientResolution> {
  const words = ingredientWords(query);
  if (words.length === 0) return { ok: false, reason: "no_match" };
  const parsed = searchProductsSpec.zod.safeParse({ query: query.slice(0, 200), limit: 20 });
  if (!parsed.success) return { ok: false, reason: "no_match" };
  const res = await searchProductsSpec.run(parsed.data, ctx, repo);
  if (!res.ok) return { ok: false, reason: res.code === "unavailable" ? "no_current_offer" : "no_match" };
  const ranked: { product: Product; match: IngredientHit; grocery: boolean; typed: boolean; literal: number; i: number }[] = [];
  const rows = (res.data as { results: { product_id: string }[] }).results;
  for (let i = 0; i < rows.length; i++) {
    const product = await repo.getProduct(rows[i].product_id);
    if (!product) continue;
    const match = ingredientMatch(words, product);
    if (!match) continue;
    const dept = getKnowledge(product.id);
    const d = dept ? valueOf(dept.department) : null;
    const sub = dept ? valueOf(dept.subType) : null;
    const typed = sub !== null && words.some((w) => [w, ...(SYNONYMS[w] ?? [])].some((c) => wordHit(c, sub) === "exact"));
    const head = dept && dept.headTokens.length > 0 ? dept.headTokens : wordTokens(fold(product.name));
    const literal = words.filter((w) => head.includes(w)).length;
    ranked.push({ product, match, grocery: d === null || GROCERY.has(d), typed, literal, i });
  }
  if (ranked.length === 0) return { ok: false, reason: "no_match" };
  ranked.sort((a, b) => Number(b.grocery) - Number(a.grocery) || Number(b.typed) - Number(a.typed) || b.literal - a.literal || (a.match === b.match ? 0 : a.match === "exact" ? -1 : 1) || a.i - b.i);
  const [best, ...rest] = ranked;
  return { ok: true, product: best.product, match: best.match, others: rest.filter((r) => r.grocery === best.grocery).slice(0, 5).map((r) => r.product) };
}
