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
/** Shortest query stem that is typo-matched at all (R2): "sko", "riž" never become a guess. */
export const MIN_FUZZY_LENGTH = 4;
/**
 * Shortest query stem whose typo alone may stand for a product (R2). A shorter one ("grah" → Grad, "lint" → Lino) is
 * either a swap of two adjacent letters ("mlkeo" → mleko) or only refines a product another query word names.
 */
export const SOLE_FUZZY_LENGTH = 5;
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
  /** Stems printed only after "brez" ("Krekerji brez soli"): the product does NOT contain them. */
  negatedOnly: Set<string>;
  /** Stems naming what the product IS: head-noun tokens + head lemma, minus brand, ingredient and negated stems. */
  headStems: Set<string>;
  /** Folded, unstemmed brand / line tokens: "sola" is the brand Sola, "soli" (salt) only shares its stem. */
  brandTokens: Set<string>;
  /** A toy / pet product (knowledge department baby or pets), whose names borrow food words. */
  borrowsNames: boolean;
  /** Stem of the first name word ("Plenice …", "Briketi …"): what a toy / pet product plainly calls itself. */
  leadStem: string | null;
  /** Adjective stem of the name → stems of the name words it stands in front of ("pasja" → "uta"). */
  modifies: Map<string, Set<string>>;
};

/**
 * How a word term was satisfied on one product (R2). `strong`: by the word itself, a plausible inflection or
 * derivation, a spelling variant / synonym, the category, or an ingredient / alias — NOT by a bare prefix
 * ("sol" → "solata"), a typo, a stem that only collides with a brand ("soli" → Sola) or a word the product prints
 * after "brez". `head`: the strong match names what the product IS (head noun, head lemma, category, the brand typed
 * as such), not only a flavour, ingredient, alias or purpose.
 */
type TermMatch = { value: number; fuzzy: boolean; direct?: boolean; strong: boolean; head: boolean; borrowed?: boolean; dependent?: boolean };

const INFLECTION_TAIL = /^(?:[aeiou]|[aeiou][jvmh]|j[aeiou]|ami|ega|emu|ima|eh)$/;
/** Derivations that keep the meaning of a 5+ letter base ("jagod" → "jagodn", "kokos" → "kokosov"). */
const DERIVATION_TAIL = /^(?:n|sk|in|ast|ov|ev)[aeiou]?$/;

/**
 * Whether `longer` is `base` plus a plausible Slovenian inflection / derivation ending (both already stemmed), so a
 * prefix match counts as the word itself. "sol" → "solat" (solata) is not; "jagod" → "jagodn" (jagodni) is.
 */
export function isInflectionOf(base: string, longer: string, derivations = true): boolean {
  if (!longer.startsWith(base)) return false;
  const tail = longer.slice(base.length);
  return tail === "" || INFLECTION_TAIL.test(tail) || (derivations && base.length >= 5 && DERIVATION_TAIL.test(tail));
}

/** Attribute / variant agreement of a hit with what the query asked (zero, bio, 3,5 %, 1 l, 6 x). */
export type VariantMatch = "exact" | "partial" | "none";

export type SearchHit = {
  product: Product;
  score: number;
  matched: string[];
  /** Subset of matched terms that only matched via typo tolerance. */
  fuzzy: string[];
  unmatched: string[];
  /** Every term matched, none only by a bare prefix, a brand-stem collision or a "brez X" word (typos still count). */
  exact: boolean;
  /**
   * R2: every content term (all terms except the function word "brez") is strongly satisfied AND at least one word
   * term names what the product is (head), unless the query has only attribute / variant words. A confident row
   * is a full answer; any other row is related / partial / a typo guess and must be presented as such.
   */
  confident?: boolean;
  /** Matched terms satisfied only weakly: bare prefix, typo, brand-stem collision, a "brez X" word. */
  weak?: string[];
  /** Content terms this row strongly satisfies. */
  satisfied?: string[];
  /** full = confident; partial = a head match but some term unsatisfied; related = no head match; fuzzy = typo-only. */
  relation?: "full" | "partial" | "related" | "fuzzy";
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

/** Prepositions / conjunctions that end the head phrase of an alias. */
const ALIAS_BREAK = new Set(["za", "z", "s", "v", "na", "iz", "brez", "ali", "in", "po", "od", "do", "pri", "with", "for", "and", "&"]);

/**
 * Folded word forms that are adjectives modifying the next word: possessive / relational -ov/-ev/-in, -nski/-jski/-čki,
 * -čni/-sni, and -ji/-ja after a consonant other than l/n/c ("ribja", "kozji"; never "olje", "višnje").
 */
const ADJECTIVE_FORM = /(?:ov|ev)[aoie]?$|(?:[nj]sk|ck|cn|sn|ln)[aoie]$|[bdfgkmprstvz]j[aeio]$/;

const COORDINATOR = new Set(["ali", "in"]);
const BORROWING_DEPARTMENTS = new Set<string>(["baby", "pets"]);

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
  const headTokenStems = new Set((k?.headTokens ?? []).map(stem));
  const ingredientOnly = new Set((k?.ingredientTokens ?? []).map(stem).filter((t) => !headTokenStems.has(t)));
  const headType = k && k.subType !== "unavailable" ? stem(k.subType.value) : null;
  for (const t of ingredientOnly) if ((weights.get(t) ?? 0) > INGREDIENT_CAP) weights.set(t, INGREDIENT_CAP);
  // "brez X" (brez soli, brez dodanega sladkorja): X is what the product lacks. Only stems never printed un-negated.
  const negated = new Set<string>();
  const plain = new Set<string>();
  for (const text of [p.name, ...p.aliases, p.descriptor, p.brand, p.line]) {
    if (!text) continue;
    const toks = wordTokens(fold(text));
    const neg = new Set<number>();
    toks.forEach((t, i) => {
      if (t !== "brez") return;
      neg.add(i + 1);
      if (/(?:ega|ih)$/.test(toks[i + 1] ?? "")) neg.add(i + 2);
    });
    toks.forEach((t, i) => (neg.has(i) ? negated : plain).add(stem(t)));
  }
  const negatedOnly = new Set([...negated].filter((t) => !plain.has(t)));
  const brandStems = stemsOf(p.brand, p.line);
  const nameStems = stemsOf(p.name);
  // What the product IS. When the name prints its kind, that kind ("Kokošja pašteta" is a pašteta, "Chefova torta
  // cheesecake mango" a torta) plus name words that stand alone as an alias ("burrata" on Sir Burrata, "cheesecake");
  // else the knowledge head tokens (or the whole name). Alias words the name and descriptor never print are curated
  // synonyms of the product itself ("gobe" on šampinjoni, "parfum" on a parfumska voda); one the descriptor lists is a
  // variant / flavour ("limona, višnja ali mango" on a radler), not what the product is.
  // An alias names the product by its head noun: the last word before any preposition ("kokosovi bonboni" → bonboni,
  // "kapsule za kavo" → kapsule, "mango torta" → torta), never the modifier in front of it.
  // Aliases that repeat the whole name (with or without the brand) say nothing about its head and are skipped.
  const nameText = wordTokens(fold(p.name)).join(" ");
  const aliasHeads = p.aliases.flatMap((a) => {
    const toks = wordTokens(fold(a));
    if (toks.join(" ").includes(nameText)) return [];
    const cut = toks.findIndex((t) => ALIAS_BREAK.has(t));
    const seg = cut < 0 ? toks : toks.slice(0, cut);
    return seg.length > 0 ? [stem(seg[seg.length - 1])] : [];
  });
  const descStems = stemsOf(p.descriptor);
  // Name words that only modify the head noun or list its flavours are not what the product is: an adjective in
  // front of another word ("lešnikov namaz", "Višnjeva torta", "Sezamovo olje", "Ribja pašteta") and, when the name
  // prints its kind, a coordinated list after it ("Sirup jabolko & cimet", "Krof čokolada vanilija ali čokolada
  // lešnik", "Trdi bonboni karamela-lešnik", "Briketi za pse … jagnjetina in riž"). "Persil gel ali prašek" (the
  // coordinator right after the head joins alternatives of the kind) and "Sir Burrata" / "Vino Prosecco" (no list)
  // keep their words.
  const nameToks = wordTokens(fold(p.name.replace(/\s*[&+]\s*|,(?!\d)|(?<=\p{L})-(?=\p{L})/gu, " ali ")));
  const modifierOnly = (() => {
    const headAt = headType ? nameToks.findIndex((t) => stem(t) === headType) : -1;
    const after = headAt >= 0 ? nameToks.slice(headAt + 1) : [];
    const flavourList = after.some((t, i) => i > 0 && COORDINATOR.has(t));
    const role = new Map<string, boolean>(); // stem → appears only as a modifier / flavour
    nameToks.forEach((t, i) => {
      if (ALIAS_BREAK.has(t)) return;
      const next = nameToks[i + 1];
      const isMod =
        (ADJECTIVE_FORM.test(t) && next !== undefined && /^[a-z]/.test(next) && !ALIAS_BREAK.has(next)) ||
        (flavourList && i > headAt);
      const s = stem(t);
      role.set(s, (role.get(s) ?? true) && isMod);
    });
    return new Set([...role].filter(([, m]) => m).map(([s]) => s));
  })();
  const adjectiveOf = new Map<string, Set<string>>();
  nameToks.forEach((t, i) => {
    const next = nameToks[i + 1];
    if (next === undefined || ALIAS_BREAK.has(t) || ALIAS_BREAK.has(next) || !ADJECTIVE_FORM.test(t) || !/^[a-z]/.test(next)) return;
    const set = adjectiveOf.get(stem(t)) ?? new Set<string>();
    adjectiveOf.set(stem(t), set.add(stem(next)));
  });
  const nameKind = (headType && nameStems.has(headType)
    ? [headType, ...aliasHeads.filter((t) => nameStems.has(t))]
    : k
      ? [...headTokenStems, ...(headType ? [headType] : [])]
      : [...nameStems]
  ).filter((t) => !/^\d/.test(t));
  // The base noun of a modifier is a modifier too ("riba" of "Ribja", "višnje" of "Višnjeva", "sezam" of "Sezamovo").
  const sameWord = (a: string, b: string) => {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return long.startsWith(short) && (short.length >= 4 || long.length - short.length <= 1);
  };
  const modifies = (t: string) => [...modifierOnly].some((m) => sameWord(t, m));
  const unmodified = nameKind.filter((t) => !modifies(t));
  const kindStems = unmodified.length > 0 ? unmodified : nameKind;
  // A curated alias head that only re-spells a modifier or an ingredient ("japonske češnje" on a LEGO set) is not its
  // kind either.
  const ingredientStems = (k?.ingredientTokens ?? []).map((t) => stem(fold(t)));
  const synonymStems = aliasHeads.filter(
    (t) => !nameStems.has(t) && !descStems.has(t) && !modifies(t) && !ingredientStems.some((i) => sameWord(i, t)),
  );
  const headStems = new Set(
    [...kindStems, ...synonymStems].filter(
      (t) => (t === headType || !brandStems.has(t)) && !ingredientOnly.has(t) && !negatedOnly.has(t) && t !== "brez",
    ),
  );
  return {
    product: p,
    weights,
    brandStems,
    nameStems,
    negatedOnly,
    headStems,
    brandTokens: new Set([p.brand, p.line].flatMap((t) => (t ? wordTokens(fold(t)) : []))),
    stems: [...weights.keys()],
    categories: new Set(p.categories),
    percents,
    sizes,
    packCounts,
    phraseText: ` ${[p.name, ...p.aliases].map((s) => wordTokens(fold(s)).join(" ")).join(" | ")} `,
    brand: p.brand ? wordTokens(fold(p.brand)).join(" ") : null,
    ingredientOnly,
    headType,
    leadStem: nameToks.length > 0 ? stem(nameToks[0]) : null,
    modifies: adjectiveOf,
    borrowsNames: !!k && k.department !== "unavailable" && BORROWING_DEPARTMENTS.has(k.department.value),
  };
}

/** Head stems of one product: the words naming what it IS (for tests and diagnostics). */
export function headStemsOf(p: Product): string[] {
  return [...indexProduct(p).headStems];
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
const NO_MATCH: TermMatch = { value: 0, fuzzy: false, strong: false, head: false };
const attr = (ok: boolean, value: number): TermMatch => (ok ? { value, fuzzy: false, strong: true, head: false } : NO_MATCH);

function matchTerm(term: QueryTerm, e: IndexEntry): TermMatch {
  switch (term.kind) {
    case "percent":
      return attr(e.percents.some((v) => Math.abs(v - term.value) < 1e-9), 2);
    case "size":
      return attr(e.sizes.some((s) => s.dim === term.dim && Math.abs(s.base - term.base) <= term.base * 0.01), 1.5);
    case "pack":
      return attr(e.packCounts.includes(term.count), 1);
    case "word": {
      // A preserved form of the produce itself ("Paradižnikovi koščki": kind paradižnik, a pantry staple) answers it
      // outside the fresh-produce category; a dessert named after the fruit ("Čoko-banana torta") still does not.
      const kindIsProduce =
        !!e.headType && e.categories.has(PANTRY_CATEGORY) && (e.headType === term.stem || term.alt.includes(e.headType));
      if (term.requiredCategory && !kindIsProduce && !e.categories.has(term.requiredCategory)) return NO_MATCH;
      // A produce word names the fruit / vegetable itself: raspberries (kind "malina") never answer "jagode", even when
      // an alias ("jagodičevje") shares the prefix. Products of an unknown or non-produce kind still match literally.
      if (term.requiredCategory && e.headType && PRODUCE_STEMS[e.headType] && e.headType !== term.stem && !term.alt.includes(e.headType)) return NO_MATCH;
      let best = 0;
      const intent = term.categories && term.categories.length > 0 ? term.categories : null;
      if (intent ? intent.some((c) => e.categories.has(c)) : term.category && e.categories.has(term.category)) {
        best = CATEGORY_WEIGHT + ([term.stem, ...term.alt].some((c) => e.nameStems.has(c)) ? CATEGORY_NAME_BONUS : 0);
        if (intent) return { value: best, fuzzy: false, direct: true, strong: true, head: true, borrowed: false };
      }
      // A broad intent word ("sladkega", "slanega") names a kind of product. Its literal stem in a name (sladka
      // smetana, slani krekerji outside the category) is only weak evidence and never outranks a category member.
      if (intent) {
        const lit = literalMatch(term, e);
        return { ...lit, value: Math.min(lit.value, INTENT_LITERAL_CAP), direct: undefined };
      }
      const lit = literalMatch(term, e, best);
      // The category itself names what the product is.
      return best > 0 ? { ...lit, strong: true, head: true, borrowed: false, dependent: false } : lit;
    }
  }
}

/** Name / field / prefix / fuzzy match of a word term, starting from an already found value. */
function literalMatch(term: Extract<QueryTerm, { kind: "word" }>, e: IndexEntry, start = 0): TermMatch {
  let best = start;
  let strong = false;
  let head = false;
  let borrowed = false;
  const cands = [term.stem, ...term.alt];
  const typedBrand = e.brandTokens.has(fold(term.text)) || (term.correction ? e.brandTokens.has(fold(term.correction)) : false);
  /** Record a strong-or-weak match of product stem `t` (reached from candidate `c`). */
  const classify = (t: string, isStrongForm: boolean, headable = true) => {
    if (!isStrongForm) return;
    // A word printed only after "brez" answers "brez X", nothing else; a negated query word never matches it plainly.
    if (e.negatedOnly.has(t) !== !!term.negated) return;
    // A stem shared only with the brand / line ("soli" vs the brand Sola) is a collision, not the word.
    if (e.brandStems.has(t) && !typedBrand && !e.headStems.has(t)) return;
    strong = true;
    if (typedBrand) head = true;
    else if (headable && e.headStems.has(t)) {
      head = true;
      if (e.borrowsNames && t !== e.leadStem) borrowed = true;
    }
  };
  // A kind noun ("med", "vodka") does not answer with a product of a known other kind (a soap "Mleko & Med") or one
  // that only lists it as an ingredient.
  // Of unknown kind, the product must print the word in its name (an alias "pomivalni stroj" on a rinse aid is a use).
  if (term.kindNoun && (e.headType ? !cands.includes(e.headType) : !cands.some((c) => e.nameStems.has(c)))) return NO_MATCH;
  for (const c of cands) {
    if (term.kindNoun && e.ingredientOnly.has(c)) continue;
    const w = e.weights.get(c);
    if (w === undefined) continue;
    if (w > best) best = w;
    classify(c, true);
  }
  const direct = best > 0;
  // A strict head noun matches exactly ("papir" is not "papirnate", "viski" is not "vitki") and only in the name,
  // aliases, brand or line: a descriptor "za pomivalni stroj" does not make a dishwasher tablet a machine.
  if (term.strict) return best > FIELD_WEIGHTS.descriptor ? { value: best, fuzzy: false, direct, strong, head, borrowed } : NO_MATCH;
  if (best >= FIELD_WEIGHTS.name) return { value: best, fuzzy: false, direct, strong, head, borrowed };
  for (const c of cands) {
    // Expansions (synonyms / occasions) prefix-match only when long enough: "cvet" (cvetje) must not hit "cvetaca".
    if (c.length < (c === term.stem ? 3 : 5)) continue;
    for (const t of e.stems) {
      // Brand names are proper names: "pivo" must not prefix-match the brand Pivka.
      if (e.brandStems.has(t)) continue;
      // A short category stem ("piv") is covered by its category; prefixing "pivska malica" is noise.
      const shortCategoryStem = !!term.category && c === term.stem && c.length <= 3;
      if (!shortCategoryStem && t.length > c.length && t.startsWith(c)) {
        // A short word is not the start of an unrelated longer one: "sol" is not "solata", "milo" is not "mileram".
        const infl = isInflectionOf(c, t);
        if (!infl && c.length <= 3) continue;
        best = Math.max(best, e.weights.get(t)! * PREFIX);
        // A derivation ("koren" → "korenina", "lešnik" → "lešnikov") keeps the meaning but names another thing:
        // strong, never the head.
        classify(t, infl, isInflectionOf(c, t, false));
      } else if (t.length >= 4 && c.length > t.length && c.startsWith(t)) {
        best = Math.max(best, e.weights.get(t)! * REVERSE_PREFIX);
        classify(t, isInflectionOf(t, c), isInflectionOf(t, c, false));
      }
    }
  }
  if (best > 0 || term.noFuzzy) return { value: best, fuzzy: false, direct, strong, head, borrowed };
  let dependentBest = 0;
  for (const c of cands) {
    // Typo tolerance needs a word long enough to carry a typo: 4+ letters, two edits only from 9 letters.
    if (c.length < MIN_FUZZY_LENGTH || /^\d/.test(c)) continue;
    const max = c.length >= 9 ? 2 : 1;
    for (const t of e.stems) {
      // Guard: a typo keeps the first letter ("jgurt" → jogurt), so "mleko" never becomes "kleko"-like noise. Long
      // words (6+ letters on both sides) may differ in the first letter at distance 1 only ("kogurt" → jogurt).
      if (t.length < 3 || /^\d/.test(t) || e.brandStems.has(t)) continue;
      if (t[0] !== c[0]) {
        if (c.length >= LONG_TYPO && t.length >= LONG_TYPO && editDistance(c, t, 1) <= 1) best = Math.max(best, e.weights.get(t)! * FUZZY);
        continue;
      }
      if (editDistance(c, t, max) > max) continue;
      const v = e.weights.get(t)! * FUZZY;
      if (c.length >= SOLE_FUZZY_LENGTH || isSwap(c, t)) best = Math.max(best, v);
      else dependentBest = Math.max(dependentBest, v);
    }
  }
  if (best > 0) return { value: best, fuzzy: true, strong: false, head: false };
  return { value: dependentBest, fuzzy: dependentBest > 0, strong: false, head: false, dependent: dependentBest > 0 };
}

export type RankOptions = {
  /** Keep only hits with at least this many matched terms (default 1). */
  minMatched?: number;
  /** Apply the relevance floor (default true). */
  floor?: boolean;
};

const isAttributeTerm = (t: QueryTerm) => t.kind !== "word" || !!t.variant;
/** "brez" is a function word: it never has to be satisfied on its own (its object carries the meaning). */
const isFunctionWord = (t: QueryTerm) => t.kind === "word" && fold(t.text) === "brez";
/** Terms a full answer must satisfy: every term except the function word "brez". */
export const contentTerms = (query: ParsedQuery): string[] => query.terms.filter((t) => !isFunctionWord(t)).map((t) => t.text);
/** Content word terms that can name what a product is (not attributes / variants, not "brez"). */
const isHeadCapable = (t: QueryTerm) => t.kind === "word" && !t.variant && !isFunctionWord(t);

type Scored = SearchHit & { strength: number; realWord: boolean; missingVariants: number; extraVariants: number; weight: number };

const isModifier = (t: QueryTerm) => t.kind === "word" && !!t.modifier;
/** How much a term counts toward coverage and the sort key: purpose modifiers count half. */
const termWeight = (t: QueryTerm) => (isModifier(t) ? 0.5 : 1);

/** Two adjacent letters swapped ("mlke" ↔ "mlek"): the one typo a 4-letter word carries without becoming another word. */
function isSwap(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const diff = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [i]));
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}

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
    const weak: string[] = [];
    const satisfied: string[] = [];
    let headHit = false;
    let headByKind = false;
    let dependentFuzzy = false;
    for (const t of terms) {
      const r = matchTerm(t, e);
      if (r.value > 0 && r.dependent) dependentFuzzy = true;
      if (r.value > 0) {
        if (r.strong) {
          if (!isFunctionWord(t)) satisfied.push(t.text);
          if (r.head && isHeadCapable(t)) {
            headHit = true;
            if (!r.borrowed) headByKind = true;
          }
        } else weak.push(t.text);
      }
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
    // A short word's typo ("lint" → Lino) only refines a product another word really names; alone it is a guess too far.
    if (dependentFuzzy && !realWord) continue;
    if (missingStrict || matched.length < minMatched ||(hasWord && !wordMatched && !allModifiers)) continue;
    if (phrase.includes(" ") && e.phraseText.includes(` ${phrase} `)) raw += PHRASE_BONUS;
    if (query.brand && e.brand === query.brand) raw += BRAND_BONUS;
    const coverage = weight / totalWeight;
    const score = Math.round(raw * (0.4 + 0.6 * coverage) * 1000) / 1000;
    const asks = terms.filter(isAttributeTerm).map((t) => t.text);
    const missingAttributes = asks.filter((a) => unmatched.includes(a));
    const variantMatch: VariantMatch = missingAttributes.length === 0 ? "exact" : missingAttributes.length < asks.length ? "partial" : "none";
    const content = terms.filter((t) => !isFunctionWord(t));
    // An adjective the query puts in front of its noun ("pasja igrača") that the product prints only in front of a
    // part or other noun ("LEGO … pasja uta": a doghouse, not a dog toy) describes something else: weak unless the
    // name prints the query's noun too. In front of the product's own kind ("Energijski napitek") it still counts.
    const words = terms.filter((t): t is Extract<QueryTerm, { kind: "word" }> => t.kind === "word");
    for (let i = 0; i + 1 < words.length; i++) {
      const [t, n] = [words[i], words[i + 1]];
      if (!satisfied.includes(t.text) || !ADJECTIVE_FORM.test(t.text)) continue;
      const nouns = [t.stem, ...t.alt].flatMap((c) => [...(e.modifies.get(c) ?? [])]);
      // Stems of one noun can differ by its last letter ("napitek" / "napitk").
      const near = (x: string, y: string) => x === y || (Math.min(x.length, y.length) >= 4 && (x.startsWith(y.slice(0, -1)) || y.startsWith(x.slice(0, -1))));
      if (nouns.length === 0 || nouns.some((s) => [...e.headStems].some((h) => near(s, h)))) continue;
      if ([n.stem, ...n.alt].some((c) => e.nameStems.has(c))) continue;
      satisfied.splice(satisfied.indexOf(t.text), 1);
      weak.push(t.text);
    }
    // Toys and pet products borrow names ("Interaktivni korenček", "Igrača miška", "Plišasti medved"): one word alone
    // names them only by their first name word ("Plenice …", "Briketi …"), category or brand, not a borrowed word.
    if (e.borrowsNames && content.filter(isHeadCapable).length < 2 && !headByKind) headHit = false;
    const confident =
      content.length > 0 && content.every((t) => satisfied.includes(t.text)) && (headHit || !content.some(isHeadCapable));
    const relation: SearchHit["relation"] = confident
      ? "full"
      : matched.length > 0 && matched.every((m) => fuzzy.includes(m))
        ? "fuzzy"
        : headHit
          ? "partial"
          : "related";
    const exact = unmatched.length === 0 && weak.every((w) => fuzzy.includes(w));
    hits.push({ product: e.product, score, matched, fuzzy, unmatched, exact, confident, weak, satisfied, relation, variantMatch, missingAttributes, directWords, strength, realWord, missingVariants, extraVariants, weight });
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
    .map(({ product, score, matched, fuzzy, unmatched, exact, confident, weak, satisfied, relation, variantMatch, missingAttributes, directWords }) => ({ product, score, matched, fuzzy, unmatched, exact, confident, weak, satisfied, relation, variantMatch, missingAttributes, directWords }));
}

/** Meaningful query terms that none of the given hits matched (they were effectively dropped). */
export function droppedTerms(query: ParsedQuery, hits: readonly SearchHit[]): string[] {
  const seen = new Set<string>();
  for (const h of hits) for (const m of h.matched) seen.add(m);
  return query.terms.map((t) => t.text).filter((t) => !seen.has(t));
}
