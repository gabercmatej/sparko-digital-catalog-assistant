/**
 * Search V2 ranker: scores products against a ParsedQuery with term coverage and reports, per hit, which query
 * terms matched, which matched only fuzzily (typo tolerance) and which did not match at all. `exact` is true only
 * when every term matched. Ordering: more matched terms first (a typo match counts half, a missing variant word such
 * as "zero" / "bio" / "brez laktoze" counts −1, so Cola Zero of any brand beats plain Coca-Cola for "Coca Cola Zero"),
 * then score, then editorial rank.
 *
 * Relevance floor (default on): weak matches are dropped instead of padding the list — typo-only hits when real
 * matches exist, hits whose best word match is weaker than a description word, and hits scoring below
 * RELATIVE_FLOOR × the best score. An empty list is a valid answer.
 * Pure; the per-product index is built once per products array (WeakMap cache).
 */
import { getKnowledge } from "@/lib/catalog/knowledge";
import type { Product } from "@/lib/types";
import { PRODUCE_STEMS, VARIANT_STEMS, editDistance, fold, stem, wordTokens } from "./normalize";
import type { ParsedQuery, QueryTerm } from "./parser";

const FIELD_WEIGHTS = { name: 3, aliases: 3, brand: 1.5, line: 1.5, descriptor: 1 } as const;
/** A query word naming a category (sir, pivo, sadje) matches every product of that category at least as strongly as a name word. */
const CATEGORY_WEIGHT = 3.5;
/** Bonus when the category word is also in the product name ("Heineken svetlo pivo" above a radler for "pivo"). */
const CATEGORY_NAME_BONUS = 0.5;
/** Most a broad intent word ("sladkega") earns from a literal, non-category match. */
const INTENT_LITERAL_CAP = 0.5;
/** A purpose modifier ("za h kavi", "za na zabavo") describes the use, not the product: it counts at this fraction. */
const MODIFIER_FACTOR = 0.4;
const PREFIX = 0.7;
const REVERSE_PREFIX = 0.6;
const FUZZY = 0.45;
/** Minimum length (query candidate and index stem) for a typo in the first letter. */
export const LONG_TYPO = 6;
const PHRASE_BONUS = 2.5;
const BRAND_BONUS = 2;
/** Primary-key penalty per variant word the product lacks. */
const VARIANT_PENALTY = 1;
/**
 * Head noun over ingredient (knowledge layer): a word that names only what the product CONTAINS ("Mlinci z jajci",
 * "Jogurt z jagodami") matches at most like a description word, and a word equal to the product's head-noun lemma
 * (what the product IS) earns a bonus, so "jajca" ranks eggs above egg noodles and "kisla smetana" ranks sour cream
 * above sour-cream crisps.
 */
const INGREDIENT_CAP = 1;
const HEAD_TYPE_BONUS = 0.75;
/** Shelf-staple category: canned / dried forms of a fruit or vegetable live here, not in sadje / zelenjava. */
const PANTRY_CATEGORY = "osnovna-zivila";
/** A word printed in the product name ranks above the same word found only in the search aliases. */
const NAME_HIT_BONUS = 0.3;
/** A hit needs at least one word match this strong (= exact description word; name prefix / typo also pass). */
export const MIN_WORD_STRENGTH = 1;
/** Hits scoring below this share of the best score are dropped. */
export const RELATIVE_FLOOR = 0.4;

type IndexEntry = {
  product: Product;
  weights: Map<string, number>;
  stems: string[];
  categories: Set<string>;
  percents: number[];
  sizes: { base: number; dim: "mass" | "volume" }[];
  packCounts: number[];
  phraseText: string;
  brand: string | null;
  /** Stems of the brand / line fields: proper names, matched only exactly (never by prefix or typo). */
  brandStems: Set<string>;
  /** Stems of the product name (a category word that is also in the name ranks above a category-only match). */
  nameStems: Set<string>;
  /** Stems that only name an ingredient / flavour (after "z/s/v/iz/na"), never the product kind (knowledge layer). */
  ingredientOnly: Set<string>;
  /** Stem of the head-noun lemma (knowledge subType), or null. */
  headType: string | null;
};

/** Attribute / variant agreement of a hit with what the query asked (zero, bio, 3,5 %, 1 l, 6 x). */
export type VariantMatch = "exact" | "partial" | "none";

export type SearchHit = {
  product: Product;
  score: number;
  matched: string[];
  /** Subset of matched terms that only matched via typo tolerance. */
  fuzzy: string[];
  unmatched: string[];
  exact: boolean;
  /** "exact" = every attribute / variant term of the query matched (also when the query asked none). */
  variantMatch: VariantMatch;
  /** Attribute / variant terms of the query this product lacks. */
  missingAttributes: string[];
  /**
   * Word terms matched directly: by their own stem, a spelling variant or the category (not only by a prefix or a
   * typo). Together with variantMatch, matched and fuzzy it forms the match band used for status ordering.
   */
  directWords?: number;
};

const cache = new WeakMap<readonly Product[], IndexEntry[]>();

const PERCENT_RE = /(\d+(?:[.,]\d+)?)\s*%/g;
const SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(kg|g|ml|dl|cl|l)\b/g;
const SIZE_FACTOR: Record<string, [number, "mass" | "volume"]> = { kg: [1000, "mass"], g: [1, "mass"], l: [1000, "volume"], dl: [100, "volume"], cl: [10, "volume"], ml: [1, "volume"] };

function indexProduct(p: Product): IndexEntry {
  const weights = new Map<string, number>();
  const add = (text: string | null, w: number) => {
    if (!text) return;
    for (const t of wordTokens(fold(text))) {
      if (t.length < 2 && !/^\d$/.test(t)) continue;
      const s = stem(t);
      if ((weights.get(s) ?? 0) < w) weights.set(s, w);
    }
  };
  add(p.name, FIELD_WEIGHTS.name);
  for (const a of p.aliases) add(a, FIELD_WEIGHTS.aliases);
  add(p.brand, FIELD_WEIGHTS.brand);
  add(p.line, FIELD_WEIGHTS.line);
  add(p.descriptor, FIELD_WEIGHTS.descriptor);

  const attrText = [p.name, p.descriptor ?? "", p.packSize].join(" ").toLowerCase();
  const percents = [...attrText.matchAll(PERCENT_RE)].map((m) => Number(m[1].replace(",", ".")));
  const sizes: IndexEntry["sizes"] = [...p.packSize.toLowerCase().matchAll(SIZE_RE)].map((m) => {
    const [f, dim] = SIZE_FACTOR[m[2]];
    return { base: Math.round(Number(m[1].replace(",", ".")) * f), dim };
  });
  if (p.quantity && p.quantity.unit !== "kos") {
    const [f, dim] = SIZE_FACTOR[p.quantity.unit];
    sizes.push({ base: Math.round(p.quantity.amount * f), dim });
  }
  const packCounts: number[] = [];
  const multi = /(\d+)\s*[x×]/.exec(p.packSize);
  if (multi) packCounts.push(Number(multi[1]));
  const pieces = /(\d+)\s*(?:kos|kapsul|tablet|rol|vreč)/i.exec(p.packSize);
  if (pieces) packCounts.push(Number(pieces[1]));
  if (p.quantity?.unit === "kos") packCounts.push(p.quantity.amount);

  const stemsOf = (...texts: (string | null)[]) =>
    new Set(texts.flatMap((t) => (t ? wordTokens(fold(t)).map(stem) : [])));
  const k = getKnowledge(p.id);
  const headStems = new Set((k?.headTokens ?? []).map(stem));
  const ingredientOnly = new Set((k?.ingredientTokens ?? []).map(stem).filter((t) => !headStems.has(t)));
  const headType = k && k.subType !== "unavailable" ? stem(k.subType.value) : null;
  for (const t of ingredientOnly) if ((weights.get(t) ?? 0) > INGREDIENT_CAP) weights.set(t, INGREDIENT_CAP);
  return {
    product: p,
    weights,
    brandStems: stemsOf(p.brand, p.line),
    nameStems: stemsOf(p.name),
    stems: [...weights.keys()],
    categories: new Set(p.categories),
    percents,
    sizes,
    packCounts,
    phraseText: ` ${[p.name, ...p.aliases].map((s) => wordTokens(fold(s)).join(" ")).join(" | ")} `,
    brand: p.brand ? wordTokens(fold(p.brand)).join(" ") : null,
    ingredientOnly,
    headType,
  };
}

function getIndex(products: readonly Product[]): IndexEntry[] {
  let idx = cache.get(products);
  if (!idx) {
    idx = products.map(indexProduct);
    cache.set(products, idx);
  }
  return idx;
}

/** Best match quality × field weight of one term on one product (0 = no match). */
function matchTerm(term: QueryTerm, e: IndexEntry): { value: number; fuzzy: boolean; direct?: boolean } {
  switch (term.kind) {
    case "percent":
      return { value: e.percents.some((v) => Math.abs(v - term.value) < 1e-9) ? 2 : 0, fuzzy: false };
    case "size":
      return { value: e.sizes.some((s) => s.dim === term.dim && Math.abs(s.base - term.base) <= term.base * 0.01) ? 1.5 : 0, fuzzy: false };
    case "pack":
      return { value: e.packCounts.includes(term.count) ? 1 : 0, fuzzy: false };
    case "word": {
      // A preserved form of the produce itself ("Paradižnikovi koščki": kind paradižnik, a pantry staple) answers it
      // outside the fresh-produce category; a dessert named after the fruit ("Čoko-banana torta") still does not.
      const kindIsProduce =
        !!e.headType && e.categories.has(PANTRY_CATEGORY) && (e.headType === term.stem || term.alt.includes(e.headType));
      if (term.requiredCategory && !kindIsProduce && !e.categories.has(term.requiredCategory)) return { value: 0, fuzzy: false };
      // A produce word names the fruit / vegetable itself: raspberries (kind "malina") never answer "jagode", even when
      // an alias ("jagodičevje") shares the prefix. Products of an unknown or non-produce kind still match literally.
      if (term.requiredCategory && e.headType && PRODUCE_STEMS[e.headType] && e.headType !== term.stem && !term.alt.includes(e.headType)) return { value: 0, fuzzy: false };
      let best = 0;
      const intent = term.categories && term.categories.length > 0 ? term.categories : null;
      if (intent ? intent.some((c) => e.categories.has(c)) : term.category && e.categories.has(term.category)) {
        best = CATEGORY_WEIGHT + ([term.stem, ...term.alt].some((c) => e.nameStems.has(c)) ? CATEGORY_NAME_BONUS : 0);
        if (intent) return { value: best, fuzzy: false, direct: true };
      }
      // A broad intent word ("sladkega", "slanega") names a kind of product. Its literal stem in a name (sladka
      // smetana, slani krekerji outside the category) is only weak evidence and never outranks a category member.
      if (intent) {
        const lit = literalMatch(term, e);
        return { value: Math.min(lit.value, INTENT_LITERAL_CAP), fuzzy: lit.fuzzy };
      }
      return literalMatch(term, e, best);
    }
  }
}

/** Name / field / prefix / fuzzy match of a word term, starting from an already found value. */
function literalMatch(term: Extract<QueryTerm, { kind: "word" }>, e: IndexEntry, start = 0): { value: number; fuzzy: boolean; direct?: boolean } {
  let best = start;
  const cands = [term.stem, ...term.alt];
  // A kind noun ("med", "vodka") does not answer with a product of a known other kind (a soap "Mleko & Med") or one
  // that only lists it as an ingredient.
  // Of unknown kind, the product must print the word in its name (an alias "pomivalni stroj" on a rinse aid is a use).
  if (term.kindNoun && (e.headType ? !cands.includes(e.headType) : !cands.some((c) => e.nameStems.has(c)))) return { value: 0, fuzzy: false };
  for (const c of cands) {
    if (term.kindNoun && e.ingredientOnly.has(c)) continue;
    const w = e.weights.get(c);
    if (w !== undefined && w > best) best = w;
  }
  const direct = best > 0;
  // A strict head noun matches exactly ("papir" is not "papirnate", "viski" is not "vitki") and only in the name,
  // aliases, brand or line: a descriptor "za pomivalni stroj" does not make a dishwasher tablet a machine.
  if (term.strict) return best > FIELD_WEIGHTS.descriptor ? { value: best, fuzzy: false, direct } : { value: 0, fuzzy: false };
  if (best >= FIELD_WEIGHTS.name) return { value: best, fuzzy: false, direct };
  for (const c of cands) {
    // Expansions (synonyms / occasions) prefix-match only when long enough: "cvet" (cvetje) must not hit "cvetaca".
    if (c.length < (c === term.stem ? 3 : 5)) continue;
    for (const t of e.stems) {
      // Brand names are proper names: "pivo" must not prefix-match the brand Pivka.
      if (e.brandStems.has(t)) continue;
      // A short category stem ("piv") is covered by its category; prefixing "pivska malica" is noise.
      const shortCategoryStem = !!term.category && c === term.stem && c.length <= 3;
      if (!shortCategoryStem && t.length > c.length && t.startsWith(c)) best = Math.max(best, e.weights.get(t)! * PREFIX);
      else if (t.length >= 4 && c.length > t.length && c.startsWith(t)) best = Math.max(best, e.weights.get(t)! * REVERSE_PREFIX);
    }
  }
  if (best > 0 || term.noFuzzy) return { value: best, fuzzy: false, direct };
  for (const c of cands) {
    if (c.length < 4 || /^\d/.test(c)) continue;
    const max = c.length >= 7 ? 2 : 1;
    for (const t of e.stems) {
      // Guard: a typo keeps the first letter ("jgurt" → jogurt), so "mleko" never becomes "kleko"-like noise. Long
      // words (6+ letters on both sides) may differ in the first letter at distance 1 only ("kogurt" → jogurt).
      if (t.length < 3 || /^\d/.test(t) || e.brandStems.has(t)) continue;
      if (t[0] !== c[0]) {
        if (c.length >= LONG_TYPO && t.length >= LONG_TYPO && editDistance(c, t, 1) <= 1) best = Math.max(best, e.weights.get(t)! * FUZZY);
        continue;
      }
      if (editDistance(c, t, max) <= max) best = Math.max(best, e.weights.get(t)! * FUZZY);
    }
  }
  return { value: best, fuzzy: best > 0 };
}

export type RankOptions = {
  /** Keep only hits with at least this many matched terms (default 1). */
  minMatched?: number;
  /** Apply the relevance floor (default true). */
  floor?: boolean;
};

const isAttributeTerm = (t: QueryTerm) => t.kind !== "word" || !!t.variant;

type Scored = SearchHit & { strength: number; realWord: boolean; missingVariants: number; extraVariants: number; weight: number };

const isModifier = (t: QueryTerm) => t.kind === "word" && !!t.modifier;
/** How much a term counts toward coverage and the sort key: purpose modifiers count half. */
const termWeight = (t: QueryTerm) => (isModifier(t) ? 0.5 : 1);

export function rankProducts(products: readonly Product[], query: ParsedQuery, options: RankOptions = {}): SearchHit[] {
  const terms = query.terms;
  if (terms.length === 0) return [];
  const hasWord = terms.some((t) => t.kind === "word");
  const phrase = terms
    .filter((t) => t.kind === "word")
    .map((t) => t.text)
    .join(" ");
  const minMatched = options.minMatched ?? 1;
  const totalWeight = terms.reduce((n, t) => n + termWeight(t), 0);
  // A query of modifiers only ("za otroke") keeps them as the product words.
  const allModifiers = terms.every(isModifier);
  const hits: Scored[] = [];

  for (const e of getIndex(products)) {
    let raw = 0;
    let wordMatched = false;
    let strength = 0;
    let realWord = false;
    let missingVariants = 0;
    const asked = new Set(terms.flatMap((t) => (t.kind === "word" ? [t.stem, t.text] : [])));
    // Variant words the product has but the query did not ask for (brezalkoholno, zero): a tie-break only.
    const extraVariants = [...e.nameStems].filter((s) => VARIANT_STEMS.has(s) && !asked.has(s)).length;
    const matched: string[] = [];
    const fuzzy: string[] = [];
    const unmatched: string[] = [];
    let weight = 0;
    let directWords = 0;
    let missingStrict = false;
    for (const t of terms) {
      const r = matchTerm(t, e);
      const mod = isModifier(t) && !allModifiers;
      if (r.value > 0) {
        raw += mod ? r.value * MODIFIER_FACTOR : r.value;
        weight += mod ? 0.5 : 1;
        if (t.kind === "word" && !r.fuzzy && !mod) {
          // Bonuses reward the word itself (or its spelling variants), never an occasion's expansion: "piknik" must
          // not lift an electric grill just because "žar" is printed in its name.
          const cands = t.occasion ? [t.stem] : [t.stem, ...t.alt];
          if (cands.some((c) => e.nameStems.has(c))) raw += NAME_HIT_BONUS;
          if (e.headType && cands.includes(e.headType)) raw += HEAD_TYPE_BONUS;
        }
        matched.push(t.text);
        if (r.fuzzy) fuzzy.push(t.text);
        if (t.kind === "word" && "direct" in r && r.direct) directWords++;
        if (t.kind === "word" && !mod) {
          wordMatched = true;
          strength = Math.max(strength, r.value);
          if (!r.fuzzy) realWord = true;
        }
      } else {
        // A strict head noun is required: "toaletni papir" never answers with a toilet cleaner.
        if (t.kind === "word" && t.strict) {
          missingStrict = true;
          break;
        }
        unmatched.push(t.text);
        if (t.kind === "word" && t.variant) missingVariants++;
      }
    }
    if (missingStrict || matched.length < minMatched ||(hasWord && !wordMatched && !allModifiers)) continue;
    if (phrase.includes(" ") && e.phraseText.includes(` ${phrase} `)) raw += PHRASE_BONUS;
    if (query.brand && e.brand === query.brand) raw += BRAND_BONUS;
    const coverage = weight / totalWeight;
    const score = Math.round(raw * (0.4 + 0.6 * coverage) * 1000) / 1000;
    const asks = terms.filter(isAttributeTerm).map((t) => t.text);
    const missingAttributes = asks.filter((a) => unmatched.includes(a));
    const variantMatch: VariantMatch = missingAttributes.length === 0 ? "exact" : missingAttributes.length < asks.length ? "partial" : "none";
    hits.push({ product: e.product, score, matched, fuzzy, unmatched, exact: unmatched.length === 0, variantMatch, missingAttributes, directWords, strength, realWord, missingVariants, extraVariants, weight });
  }

  let kept = hits;
  if ((options.floor ?? true) && hasWord && hits.length > 0) {
    const anyReal = hits.some((h) => h.realWord && h.strength >= MIN_WORD_STRENGTH);
    kept = hits.filter((h) => h.strength >= MIN_WORD_STRENGTH && (h.realWord || !anyReal));
    const top = Math.max(0, ...kept.map((h) => h.score));
    kept = kept.filter((h) => h.score >= top * RELATIVE_FLOOR);
  }

  const key = (h: Scored) => h.weight - h.fuzzy.length * 0.5 - h.missingVariants * VARIANT_PENALTY;
  return kept
    .sort(
      (a, b) =>
        key(b) - key(a) ||
      b.score - a.score ||
      a.product.editorialRank - b.product.editorialRank ||
        (a.product.id < b.product.id ? -1 : 1),
    )
    .map(({ product, score, matched, fuzzy, unmatched, exact, variantMatch, missingAttributes, directWords }) => ({ product, score, matched, fuzzy, unmatched, exact, variantMatch, missingAttributes, directWords }));
}

/** Meaningful query terms that none of the given hits matched (they were effectively dropped). */
export function droppedTerms(query: ParsedQuery, hits: readonly SearchHit[]): string[] {
  const seen = new Set<string>();
  for (const h of hits) for (const m of h.matched) seen.add(m);
  return query.terms.map((t) => t.text).filter((t) => !seen.has(t));
}
