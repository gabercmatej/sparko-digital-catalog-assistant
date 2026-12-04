/**
 * Category words the search parser does not read (R7-5b/c): a misspelt taste / category word (»Kaj je slatkega v
 * akciji?«, »sldkega«) is no category to the offer list and only a fuzzy name word to the search, which then answers
 * with cream and wine named »sladka« or lettuce (»solata«); a colloquial word (»za pucat«) finds nothing at all and the
 * answer becomes a false »ni v katalogih«. A user word that is not a catalog word but a near miss of exactly one
 * category stem of the search lexicon, or a known colloquial category word, is re-spelled as the category word, so the
 * tools' own category reading answers. Pure and deterministic.
 */
import { CATEGORY_WORDS, INTENT_CATEGORIES, STOPWORDS, editDistance, fold, stem, wordTokens } from "@/lib/search/normalize";
import type { BrandIndex } from "./brandTypo";

/** Colloquial words for a category (folded): »pucat«, »spucat«, »za pucanje« → cleaning products. */
const COLLOQUIAL: [RegExp, string][] = [[/^s?puc(at|ati|am|as|a|anje|anja|anju|al|ala|ali|alo|ajo)?$/, "cistila"]];

/** Category stem → the word the search reads as that category (»sladk« → »sladko«, »ciscen« → »cistila«). */
const CANONICAL: Map<string, string> = new Map(
  [...Object.keys(CATEGORY_WORDS), ...Object.keys(INTENT_CATEGORIES)].map((k) => [k, (CATEGORY_WORDS[k] ?? INTENT_CATEGORIES[k][0]).replace(/-/g, " ")]),
);

/**
 * Stems never corrected toward: meal words (the meal path reads »večer«, »kosil« itself; »večer« is no typo of
 * »večerja«) and the verb »piti« (»pite« are pies).
 */
const NO_TYPO_TARGET = new Set(["kosil", "vecerj", "malic", "zajtrk", "piti", "pitje"]);

/** `a` is `b` with letters left out (»sldk« ⊂ »sladk«). */
function subsequence(a: string, b: string): boolean {
  let i = 0;
  for (const ch of b) if (ch === a[i]) i++;
  return i === a.length;
}

/** `stem`: the stem of the user's own word (a denial may repeat it: »za pucat nimamo nič«). */
export type CategoryTypo = { word: string; stem: string; category: string; query: string };

/** The category stem a word misspells, or null (no near miss, or more than one). */
function nearCategory(w: string): string | null {
  const s = stem(w);
  if (s.length < 4) return null;
  const hits = new Set<string>();
  for (const [key, word] of CANONICAL) {
    if (key.length < 4 || key[0] !== s[0] || key === s || NO_TYPO_TARGET.has(key)) continue;
    // One edit; a 4-letter stem only as a dropped letter (»omar« is no typo of »omak«, »sldk« is one of »sladk«).
    if (editDistance(s, key, 1) > 1) continue;
    if (s.length < 5 && !subsequence(s, key)) continue;
    hits.add(word);
  }
  return hits.size === 1 ? [...hits][0] : null;
}

/**
 * The query with its colloquial or misspelt category words re-spelled as the category word; null when nothing is
 * re-spelled. A misspelling counts only for a word of 4+ letters that is no stopword and no catalog word (nor shares a
 * catalog word's stem); the catalog index is read only when a word is a near miss.
 */
export async function categoryTypo(query: string, index: () => Promise<BrandIndex>): Promise<CategoryTypo | null> {
  let idx: BrandIndex | null = null;
  const fixes = new Map<string, string>();
  for (const w of wordTokens(fold(query))) {
    if (fixes.has(w)) continue;
    const colloquial = COLLOQUIAL.find(([re]) => re.test(w));
    if (colloquial) {
      fixes.set(w, colloquial[1]);
      continue;
    }
    if (w.length < 4 || /\d/.test(w) || STOPWORDS.has(w) || CANONICAL.has(stem(w)) || CANONICAL.has(w)) continue;
    const category = nearCategory(w);
    if (!category) continue;
    idx ??= await index();
    if (idx.words.has(w) || idx.stems.has(stem(w))) continue;
    fixes.set(w, category);
  }
  if (!fixes.size) return null;
  const [word, category] = [...fixes][0];
  return { word, stem: stem(word), category, query: query.replace(/[\p{L}\d]+/gu, (m) => fixes.get(fold(m)) ?? m) };
}

/** Meal words: a meal request is answered with recipes, never as a category list. */
const MEAL_STEMS = new Set(["kosil", "vecerj", "malic", "zajtrk"]);

export type CategoryAsk = { categories: string[]; stems: string[] };

/**
 * The categories a (re-spelled) request names, with the user's own word stems: »Kaj je sladko v akciji?« → sladko.
 * Null when the request names no category (or only a meal).
 */
export function categoryAsk(query: string): CategoryAsk | null {
  const categories = new Set<string>();
  const stems = new Set<string>();
  for (const w of wordTokens(fold(query))) {
    if (STOPWORDS.has(w)) continue;
    const s = stem(w);
    const key = CANONICAL.has(s) ? s : CANONICAL.has(w) ? w : null;
    if (!key || MEAL_STEMS.has(key)) continue;
    categories.add(CANONICAL.get(key)!);
    stems.add(key);
  }
  return categories.size ? { categories: [...categories], stems: [...stems] } : null;
}

/** Words of a denial that name nothing (»Žal tega v katalogih trenutno ni.«). */
const DENIAL_FILLER =
  /^(ni|nimamo|ne|najdem|najti|nisem|nasl\p{L}*|mogoce|katalog\p{L}*|ponudb\p{L}*|zadet\p{L}*|rezultat\p{L}*|voljo|zal|trenutno|zdaj|tega|teh|takih|taksn\p{L}*|primern\p{L}*|ustrezn\p{L}*|izdelk\p{L}*|izdelek|nobene\p{L}*|nobenih|nic|nicesar|sparov\p{L}*|spar|interspar|eurospar)$/u;

/**
 * Does this denial clause deny the category the tools found products for? Yes when it names nothing else (»Ni v
 * katalogih.«) or names only the category (»Sladkarij v katalogih ni.«). A clause naming anything more is a narrower
 * claim the category hits do not refute: another product (»kokosovega mleka ni«), or a brand / kind within the
 * category (»Barcaffè kave v zrnu ni« while only ground coffee was found).
 */
export function deniesCategory(clause: string, categories: string[], stems: string[]): boolean {
  const words = wordTokens(fold(clause)).filter((w) => !STOPWORDS.has(w) && !DENIAL_FILLER.test(w));
  if (!words.length) return true;
  const own = new Set([...stems, ...categories.flatMap((c) => wordTokens(fold(c)).map(stem))]);
  return words.every((w) => own.has(stem(w)) || own.has(w) || [...own].some((s) => s.length >= 4 && stem(w).startsWith(s)));
}
