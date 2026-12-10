/**
 * Search V2 query parser: turns a free-text Slovenian shopping query into typed terms and constraints.
 *
 *  - "3,5 %"            → percent attribute (fat content etc.), never a price;
 *  - "1 l", "500 g"     → size attribute;   "6 x", "10 kosov" → pack-count attribute;
 *  - "do 5 €", "pod 3 evre", "5 eur" → budget (cents);
 *  - bare "do 5"        → budget only with options.bareNumberIsBudget, otherwise reported as uninterpreted;
 *  - "cenejše od X" / "ceneje kot X" / "alternativa za X" → intent cheaper_than with target X;
 *  - "najcenejši", "poceni" → intent cheapest;
 *  - brand detection against a lexicon of known brands; synonyms and category words are attached to terms.
 * Pure: no catalog access except the lexicon passed in.
 */
import { ADJECTIVE_FORM, CATEGORY_WORDS, ENGLISH_NOUNS, IDIOMS, INTENT_CATEGORIES, KIND_NOUN_STEMS, NEGATED_ADJECTIVE, STRICT_NOUN_STEMS, OCCASIONS, PRODUCE_STEMS, PRODUCE_WORDS, STOPWORDS, SYNONYMS, VARIANT_STEMS, diminutiveBases, editDistance, fold, stem, wordTokens } from "./normalize";
import { isKindWord } from "./kinds";

export type QueryTerm =
  | {
      kind: "word";
      text: string;
      stem: string;
      alt: string[];
      category: string | null;
      /**
       * Broad intent word ("sladkega", "slano", "za otroke"): every category it stands for (category is the first).
       * Literal name matches of such a word are capped below category membership.
       */
      categories?: string[];
      /**
       * Purpose modifier: the word follows "za" / "h" / "k" after a head word ("hrana za pse", "nekaj sladkega za h
       * kavi"). It narrows the head but is not what the user buys, so it weighs less than the head.
       */
      modifier?: boolean;
      /** The request itself is a purpose ("nekaj za pranje perila"): no head word came before "za". */
      purposeRequest?: boolean;
      /** Variant word (zero, light, bio, brez laktoze …): products lacking it rank below products having it. */
      variant?: boolean;
      /** Known dictionary word (synonym / occasion / category key / brand word): never matched by typo tolerance. */
      noFuzzy?: boolean;
      /** A specific head noun: matched exactly (stem / synonym only), and every hit must carry it. */
      strict?: boolean;
      /** A strict noun naming a product kind: products of a known other kind, or with it only as an ingredient, do not match. */
      kindNoun?: boolean;
      /** Produce word ("banane"): only products of this category match it (a banana cake is not bananas). */
      requiredCategory?: string;
      /** Occasion / meal word ("piknik", "grob"): alt lists what it stands for, not spellings of the word itself. */
      occasion?: boolean;
      /**
       * Misspelt dictionary word: the folded word it was read as ("lomarance" → "pomarance"). stem / requiredCategory
       * are those of the corrected word; text stays what the user typed.
       */
      correction?: string;
      /** The word is both a colloquial synonym and a brand / line word ("jogi" = jogurt, or the Rubin Jogi line). */
      ambiguous?: boolean;
      /** The word follows "brez" ("brez laktoze"): a product printing "brez <word>" answers it; one containing it does not. */
      negated?: boolean;
    }
  | { kind: "percent"; text: string; value: number }
  | { kind: "size"; text: string; base: number; dim: "mass" | "volume" }
  | { kind: "pack"; text: string; count: number };

export type QueryIntent = { kind: "search" } | { kind: "cheapest" } | { kind: "cheaper_than"; target: string };

export type ParsedQuery = {
  raw: string;
  folded: string;
  terms: QueryTerm[];
  /** Folded brand found in the query (from the lexicon), or null. */
  brand: string | null;
  budgetCents: number | null;
  intent: QueryIntent;
  /** Filler words removed (stopwords, trigger words). */
  ignored: string[];
  /** Pieces the parser could not interpret (e.g. a bare number). Always reported, never silently used. */
  uninterpreted: string[];
};

export type ParseOptions = {
  /** Folded brand names, e.g. ["coca cola", "spar", "s budget"]. */
  brands?: readonly string[];
  /** A bare "do 5" (no currency) is a budget only when the conversation is already about money. */
  bareNumberIsBudget?: boolean;
  /**
   * Folded words printed in the catalog (name, brand, line, aliases). A word found here is a real word and is never
   * read as a misspelt brand. Without it only the dictionary guards apply.
   */
  vocabulary?: { has(word: string): boolean };
};

const NUM = String.raw`(\d+(?:[.,]\d+)?)`;
const toNumber = (s: string) => Number(s.replace(",", "."));
const toCents = (s: string) => Math.round(toNumber(s) * 100);

const CHEAPER_THAN = /\b(?:kaj\s+)?(?:cenej\w*|bolj\s+ugodn\w*|alternativ\w*|zamenjav\w*)\s+(?:od|kot|za|k|namesto)\s+(.+)$/;
const CHEAPEST = /\b(?:najcenej\w*|poceni|cenej\w*|ugodn\w*|najugodnej\w*)\b/g;

export function parseQuery(raw: string, options: ParseOptions = {}): ParsedQuery {
  const ignored: string[] = [];
  const uninterpreted: string[] = [];
  const terms: QueryTerm[] = [];
  let budgetCents: number | null = null;
  let intent: QueryIntent = { kind: "search" };

  let text = ` ${fold(raw).replace(/\s+/g, " ").trim()} `;
  for (const [re, rep] of IDIOMS) text = text.replace(re, rep);
  const folded = text.trim();
  const cut = (re: RegExp, fn: (m: RegExpExecArray) => void) => {
    text = text.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      fn(m);
      return " ";
    });
  };

  // 1. intent: "cheaper than X" keeps X as the query; the trigger words are filler.
  const ct = CHEAPER_THAN.exec(text.replace(/[?!.]+/g, " ").trim());
  if (ct) {
    const target = ct[1].replace(/[?!.]+/g, " ").trim();
    intent = { kind: "cheaper_than", target };
    ignored.push(...wordTokens(text.replace(/[?!.]+/g, " ").trim().slice(0, ct.index + ct[0].length - ct[1].length)).filter(Boolean));
    text = ` ${target} `;
  } else {
    cut(CHEAPEST, (m) => {
      intent = { kind: "cheapest" };
      ignored.push(m[0]);
    });
  }

  // 2. percent (before money: "3,5 %" is never a price).
  cut(new RegExp(`${NUM}\\s*%`, "g"), (m) => terms.push({ kind: "percent", text: `${m[1]} %`, value: toNumber(m[1]) }));

  // 3. money with an explicit currency.
  cut(new RegExp(`(?:\\b(?:do|pod|max|maks|najvec|manj\\s+kot|za)\\s+)?${NUM}\\s*(?:€|eur\\w*|evr\\w*)`, "g"), (m) => {
    budgetCents = toCents(m[1]);
  });

  // 4. sizes and pack counts.
  cut(new RegExp(`${NUM}\\s*(kg|g|ml|dl|cl|l)\\b`, "g"), (m) => {
    const n = toNumber(m[1]);
    const unit = m[2];
    const factor: Record<string, [number, "mass" | "volume"]> = { kg: [1000, "mass"], g: [1, "mass"], l: [1000, "volume"], dl: [100, "volume"], cl: [10, "volume"], ml: [1, "volume"] };
    const [f, dim] = factor[unit];
    terms.push({ kind: "size", text: `${m[1]} ${unit}`, base: Math.round(n * f), dim });
  });
  // A fat figure beside a dairy word written with a fat word instead of the percent sign ("mleko 3,5 m.m.",
  // "jogurt 1,5 mm", "skuta 0,5 mascobe"). Review L2: a bare decimal ("mleko 3,5", "mleko do 1,5", "mleko 2x 1,5")
  // may be a price, a volume or a pack size, so it is never read as fat; the dairy word must be a whole word
  // ("sirup 0,7" is not "sir").
  if (/(?:^|\s)(?:mlek\w*|jogurt\w*|smetan\w*|kefir\w*|skut\w*|masl[oa]\w*|sir(?:a|u|om|i|ov|e|n\w*|ck\w*)?)(?=[\s,.;:!?]|$)/.test(text)) {
    cut(/(?<![\d,.])(\d+,\d)\s*(?:m\.\s*m\.?|mm|mascob\w*|mast\w*)(?=[\s,;:!?]|$)/g, (m) => terms.push({ kind: "percent", text: `${m[1]} %`, value: toNumber(m[1]) }));
  }
  // "6x0,5" with no unit: the pack count is certain, the per-piece size is not (l? kg?): keep the count only.
  cut(/(\d+)\s*[x×]\s*\d+(?:[.,]\d+)?(?=\s|$)/g, (m) => terms.push({ kind: "pack", text: m[0].trim(), count: Number(m[1]) }));
  cut(/(\d+)\s*(?:x|×|kos\w*|pak\w*)(?=\s|$)/g, (m) => terms.push({ kind: "pack", text: m[0].trim(), count: Number(m[1]) }));

  // 5. bare "do 5": budget only with the context flag.
  cut(new RegExp(`\\b(?:do|pod|max|maks|najvec)\\s+${NUM}\\b`, "g"), (m) => {
    if (options.bareNumberIsBudget) budgetCents = toCents(m[1]);
    else uninterpreted.push(m[0].trim());
  });

  // 6. brand (longest lexicon entry found as a whole-word sequence). Only when the query names no brand as typed: a
  // word one edit away from exactly one brand word ("nescafee" → nescafe) is read as that brand word, if it is not
  // itself a brand word, a catalog word or a dictionary word (a real brand, "milka", is never turned into another
  // one), and only when the corrected words then form a whole brand entry.
  const lexWords = lexiconWords(options.brands ?? []);
  const sortedBrands = [...(options.brands ?? [])].sort((x, y) => y.length - x.length);
  const findBrand = (words: string[]) => {
    const remaining = ` ${words.join(" ")} `;
    return sortedBrands.find((b) => b.length >= 2 && remaining.includes(` ${b} `)) ?? null;
  };
  const brandFix = new Map<string, string>();
  let brand = findBrand(wordTokens(text));
  if (brand === null) {
    for (const w of wordTokens(text)) {
      const fix = brandTypoFix(w, lexWords, options.vocabulary);
      if (fix) brandFix.set(w, fix);
    }
    if (brandFix.size > 0) {
      brand = findBrand(wordTokens(text).map((w) => brandFix.get(w) ?? w));
      const inBrand = new Set(brand ? brand.split(" ") : []);
      for (const [w, fix] of brandFix) if (!inBrand.has(fix)) brandFix.delete(w);
    }
  }

  // 7. words. Words of the detected brand are never typo-matched ("persil" must not hit "perilo").
  const brandWords = new Set(brand ? brand.split(" ") : []);
  // Purpose modifiers: a content word after "za" / "h" / "k", once a head word was seen ("hrana za pse"). Without a
  // head ("kaj za žar", "nekaj za otroke") the word after "za" is the request itself.
  let sawHead = false;
  let afterFor = false;
  let inPurpose = false;
  let afterWithout = false;
  let purposeRequest = false;
  let lastNegated = false;
  // English nouns are read only when every content word is one ("milk chocolate"), never beside a literal word.
  const contentWords = wordTokens(text).filter((t) => !/^\d+$/.test(t) && !STOPWORDS.has(t));
  const englishQuery = contentWords.length > 0 && contentWords.every((t) => !!ENGLISH_NOUNS[t] && !brandWords.has(t));
  for (const typed of wordTokens(text)) {
    // A misspelt brand word is matched as the brand word; text stays what the user typed, correction says the fix.
    const brandCorrection = brandFix.get(typed) ?? null;
    const w = brandCorrection ?? typed;
    if (/^\d+$/.test(w)) {
      uninterpreted.push(w);
      continue;
    }
    if (STOPWORDS.has(w)) {
      ignored.push(w);
      // A stopword closes the "brez" noun phrase and the purpose phrase; a coordinator right after a negated noun
      // continues the negation ("brez glutena in laktoze").
      afterWithout = (w === "in" || w === "ali") && lastNegated;
      lastNegated = false;
      inPurpose = false;
      if (w === "za" || w === "h" || w === "k") afterFor = sawHead;
      if (w === "za" && !sawHead) purposeRequest = true;
      continue;
    }
    let s = stem(w);
    const bases = diminutiveBases(s);
    // A diminutive base reaches SYNONYMS only for a word that is not itself a product noun: "kolač" is a kind of its
    // own (cake), not the small form of "kola" (cola).
    const typedKind = brandCorrection === null && isKindWord(w);
    const english = englishQuery ? ENGLISH_NOUNS[w] : undefined;
    const syn = SYNONYMS[w] ?? SYNONYMS[s] ?? english ?? (typedKind ? [] : bases.map((b) => SYNONYMS[b]).find(Boolean)) ?? [];
    const occ = OCCASIONS[w] ?? OCCASIONS[s] ?? [];
    const synStems = syn.map(stem);
    // Diminutive bases are candidates only when the word itself is not a known dictionary word.
    const known = syn.length > 0 || occ.length > 0 || !!CATEGORY_WORDS[s] || !!CATEGORY_WORDS[w] || !!INTENT_CATEGORIES[s];
    // A long unknown word one substituted / swapped letter away from a produce word is that word misspelt
    // ("lomarance" → "pomarance"): it is read as the produce word, category restriction included, instead of
    // typo-matching a flavour ("pomaranča" in a juice). Same length only, so "jagodni" / "breskov" stay themselves.
    let correction: string | null = brandCorrection;
    // A known product noun ("kumina", "ribez", "koper") is a real word, never a typo of another one.
    const kindWord = typedKind;
    if (!known && !kindWord && !PRODUCE_STEMS[s] && !lexWords.has(w) && s.length >= 6) {
      const fix = Object.keys(PRODUCE_STEMS).find((k) => k.length === s.length && editDistance(k, s, 1) <= 1);
      if (fix) {
        correction = PRODUCE_WORDS[fix];
        s = fix;
      }
    }
    // A strict head noun is its own word: "vodka" is not a diminutive of "voda". So is a catalog brand word: a brand
    // is a name, not a small form of the noun it resembles.
    const dim = known || correction || STRICT_NOUN_STEMS.has(s) || brandWords.has(w) ? [] : bases;
    // Spelling variants (cola / kola) are not a second meaning; only a real synonym (jogi → jogurt) is.
    const ambiguous = lexWords.has(w) && synStems.some((a) => editDistance(a, s, 1) > 1 && editDistance(a, w, 1) > 1);
    const alt = [...new Set([...synStems, ...occ.map(stem), ...dim])].filter((a) => a !== s);
    const categories =
      INTENT_CATEGORIES[s] ??
      [s, w, ...synStems, ...dim].map((k) => INTENT_CATEGORIES[k] ?? (CATEGORY_WORDS[k] ? [CATEGORY_WORDS[k]] : null)).find(Boolean) ??
      [];
    const category = categories[0] ?? null;
    // "brez" negates its whole noun phrase: "brez dodanega sladkorja" lacks sugar, not only the adjective.
    const negated: boolean = afterWithout;
    afterWithout = w === "brez" || (negated && NEGATED_ADJECTIVE.test(w));
    lastNegated = negated && !afterWithout;
    // A purpose phrase ("tablete za pomivalni stroj") names what the product is for, not the product: never strict.
    // It runs from the word after "za" / "h" / "k" through its adjectives to the first noun ("pomivalni stroj").
    if (afterFor) inPurpose = true;
    const purpose = inPurpose;
    if (inPurpose && !ADJECTIVE_FORM.test(w)) inPurpose = false;
    // A repeated word is one term, unless "brez" turns it around ("sladkor brez sladkorja" asks for both).
    if (terms.some((t) => t.kind === "word" && t.stem === s && !!t.negated === negated)) continue;
    const variant = VARIANT_STEMS.has(s) || VARIANT_STEMS.has(w);
    const requiredCategory = negated ? null : (PRODUCE_STEMS[s] ?? synStems.map((k) => PRODUCE_STEMS[k]).find(Boolean) ?? null);
    const strict = STRICT_NOUN_STEMS.has(s) && !brandWords.has(w) && !purpose && !negated;
    const kindNoun = strict && KIND_NOUN_STEMS.has(s);
    const noFuzzy = strict || syn.length > 0 || occ.length > 0 || category !== null || brandWords.has(w) || requiredCategory !== null || brandCorrection !== null || kindWord;
    const intentWord = categories.length > 1 || !!INTENT_CATEGORIES[s];
    const modifier = afterFor;
    afterFor = false;
    sawHead = true;
    terms.push({
      kind: "word",
      text: typed,
      stem: s,
      alt,
      category,
      ...(intentWord ? { categories } : {}),
      ...(modifier ? { modifier } : {}),
      ...(purposeRequest ? { purposeRequest } : {}),
      ...(variant ? { variant } : {}),
      ...(noFuzzy ? { noFuzzy } : {}),
      ...(strict ? { strict } : {}),
      ...(kindNoun ? { kindNoun } : {}),
      ...(requiredCategory ? { requiredCategory } : {}),
      ...(occ.length > 0 ? { occasion: true } : {}),
      ...(correction ? { correction } : {}),
      ...(ambiguous ? { ambiguous } : {}),
      ...(negated ? { negated } : {}),
    });
  }

  return { raw, folded, terms, brand, budgetCents, intent, ignored, uninterpreted };
}

/**
 * The single brand word a misspelt query word stands for ("nescafee" → "nescafe"), or null. Only words of 5+ letters
 * that are not brand words, catalog words, stopwords or dictionary words; the brand word must be 5+ letters, share the
 * first letter, be one edit away, and be the only such brand word (two candidates = no guess).
 */
function brandTypoFix(w: string, lexWords: ReadonlySet<string>, vocab: ParseOptions["vocabulary"]): string | null {
  if (w.length < 5 || !/^[a-z]+$/.test(w) || lexWords.has(w) || STOPWORDS.has(w) || vocab?.has(w)) return null;
  const s = stem(w);
  // Diminutives of dictionary words too: "pivko" is a small beer, not the brand Pivka.
  for (const k of [w, s, ...diminutiveBases(s)]) {
    if (SYNONYMS[k] || OCCASIONS[k] || CATEGORY_WORDS[k] || INTENT_CATEGORIES[k] || PRODUCE_STEMS[k]) return null;
  }
  let found: string | null = null;
  for (const lw of lexWords) {
    if (lw.length < 5 || lw[0] !== w[0] || Math.abs(lw.length - w.length) > 1) continue;
    if (editDistance(lw, w, 1) <= 1) {
      if (found !== null) return null;
      found = lw;
    }
  }
  return found;
}

const lexWordCache = new WeakMap<readonly string[], Set<string>>();
/** Every single word of the brand lexicon ("jogi", "coca", "cola" …). */
function lexiconWords(brands: readonly string[]): Set<string> {
  let s = lexWordCache.get(brands);
  if (!s) {
    s = new Set(brands.flatMap((b) => b.split(" ")));
    lexWordCache.set(brands, s);
  }
  return s;
}

/** Folded brand lexicon from product brand / line fields. */
export function brandLexicon(products: readonly { brand: string | null; line: string | null }[]): string[] {
  const out = new Set<string>();
  for (const p of products) {
    for (const v of [p.brand, p.line]) {
      if (!v) continue;
      const f = wordTokens(fold(v)).join(" ");
      if (f.length >= 3 && !STOPWORDS.has(f)) out.add(f);
    }
  }
  return [...out];
}
