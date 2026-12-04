import { getProduct, products } from "@/lib/catalog";
import { editDistance, fold, stem, wordTokens } from "@/lib/search/normalize";
import type { ToolResult } from "./contracts";
import type { TurnLedger } from "./ledger";

/**
 * Search results that are a guess at another product's name. search_products tolerates typos, so "cokolado lint"
 * (Lindt, not in the catalogs) also matches "Lino Lada": the word "lint" was matched only fuzzily, and the name word it
 * matched ("lino") belongs to that one product alone. Such a hit is a different product the user did not name: it may
 * be offered in words ("Si mislil Lino Lado?") but never shown as a card, which would present it as the answer.
 * A typo of a common word ("kogurt" → jogurt, "gell" → gel) matches the name words of many products and is a
 * correction, not a guess: those cards stay.
 */

type Row = { product_id?: unknown; match?: { fuzzy?: unknown } };

const nameStems = (name: string) => wordTokens(fold(name)).map(stem);

/** Name stem → identity keys of the products whose name carries it (a product's catalogs share one identity). */
let nameIndex: Map<string, Set<string>> | null = null;
function identitiesNamed(s: string): number {
  if (!nameIndex) {
    nameIndex = new Map();
    for (const p of products) {
      for (const st of nameStems(p.name)) {
        const set = nameIndex.get(st) ?? new Set<string>();
        set.add(p.identityKey);
        nameIndex.set(st, set);
      }
    }
  }
  return nameIndex.get(s)?.size ?? 0;
}

/** The name stem a fuzzy query word matched (same bound as the ranker: 1 edit, 2 for 7+ letters), or null. */
function fuzzyNameStem(word: string, name: string): string | null {
  const w = stem(fold(word));
  if (w.length < 4) return null;
  const max = w.length >= 7 ? 2 : 1;
  for (const s of nameStems(name)) if (s.length >= 3 && s !== w && editDistance(w, s, max) <= max) return s;
  return null;
}

/** Product ids of search_products rows matched only through a fuzzy word that names that one product alone. */
export function fuzzyNameGuesses(tool: string, result: ToolResult<unknown>): string[] {
  if (tool !== "search_products" || !result.ok) return [];
  const data = result.data as { results?: unknown; over_budget?: unknown } | null;
  const rows = [...(Array.isArray(data?.results) ? data.results : []), ...(Array.isArray(data?.over_budget) ? data.over_budget : [])] as Row[];
  const out: string[] = [];
  for (const r of rows) {
    const id = typeof r.product_id === "string" ? r.product_id : null;
    const fuzzy = Array.isArray(r.match?.fuzzy) ? r.match.fuzzy.filter((x): x is string => typeof x === "string") : [];
    const p = id ? getProduct(id) : undefined;
    if (!id || !p || !fuzzy.length) continue;
    const guess = fuzzy.some((word) => {
      const s = fuzzyNameStem(word, p.name);
      return s !== null && identitiesNamed(s) <= 1;
    });
    if (guess) out.push(id);
  }
  return out;
}

/** Hide the guessed products as cards this turn (they stay known: naming one with its price is still checked). */
export function hideFuzzyNameGuesses(tool: string, result: ToolResult<unknown>, ledger: TurnLedger): void {
  const ids = fuzzyNameGuesses(tool, result);
  if (ids.length) ledger.setDisplayPolicy({ excludeProductIds: ids });
}
