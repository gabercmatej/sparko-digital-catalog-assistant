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
import { CATEGORY_WORDS, OCCASIONS, PRODUCE_STEMS, STOPWORDS, SYNONYMS, VARIANT_STEMS, fold, stem, wordTokens } from "./normalize";

export type QueryTerm =
  | {
      kind: "word";
      text: string;
      stem: string;
      alt: string[];
      category: string | null;
      /** Variant word (zero, light, bio, brez laktoze …): products lacking it rank below products having it. */
      variant?: boolean;
      /** Known dictionary word (synonym / occasion / category key / brand word): never matched by typo tolerance. */
      noFuzzy?: boolean;
      /** Produce word ("banane"): only products of this category match it (a banana cake is not bananas). */
      requiredCategory?: string;
      /** Occasion / meal word ("piknik", "grob"): alt lists what it stands for, not spellings of the word itself. */
      occasion?: boolean;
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
  cut(/(\d+)\s*(?:x|×|kos\w*|pak\w*)(?=\s|$)/g, (m) => terms.push({ kind: "pack", text: m[0].trim(), count: Number(m[1]) }));

  // 5. bare "do 5": budget only with the context flag.
  cut(new RegExp(`\\b(?:do|pod|max|maks|najvec)\\s+${NUM}\\b`, "g"), (m) => {
    if (options.bareNumberIsBudget) budgetCents = toCents(m[1]);
    else uninterpreted.push(m[0].trim());
  });

  // 6. brand (longest lexicon entry found as a whole-word sequence).
  const remaining = ` ${wordTokens(text).join(" ")} `;
  let brand: string | null = null;
  for (const b of [...(options.brands ?? [])].sort((x, y) => y.length - x.length)) {
    if (b.length >= 2 && remaining.includes(` ${b} `)) {
      brand = b;
      break;
    }
  }

  // 7. words. Words of the detected brand are never typo-matched ("persil" must not hit "perilo").
  const brandWords = new Set(brand ? brand.split(" ") : []);
  for (const w of wordTokens(text)) {
    if (/^\d+$/.test(w)) {
      uninterpreted.push(w);
      continue;
    }
    if (STOPWORDS.has(w)) {
      ignored.push(w);
      continue;
    }
    const s = stem(w);
    const syn = SYNONYMS[w] ?? SYNONYMS[s] ?? [];
    const occ = OCCASIONS[w] ?? OCCASIONS[s] ?? [];
    const alt = [...new Set([...syn, ...occ].map(stem))].filter((a) => a !== s);
    const category = CATEGORY_WORDS[s] ?? CATEGORY_WORDS[w] ?? null;
    if (terms.some((t) => t.kind === "word" && t.stem === s)) continue;
    const variant = VARIANT_STEMS.has(s) || VARIANT_STEMS.has(w);
    const requiredCategory = PRODUCE_STEMS[s] ?? null;
    const noFuzzy = syn.length > 0 || occ.length > 0 || category !== null || brandWords.has(w) || requiredCategory !== null;
    terms.push({
      kind: "word",
      text: w,
      stem: s,
      alt,
      category,
      ...(variant ? { variant } : {}),
      ...(noFuzzy ? { noFuzzy } : {}),
      ...(requiredCategory ? { requiredCategory } : {}),
      ...(occ.length > 0 ? { occasion: true } : {}),
    });
  }

  return { raw, folded, terms, brand, budgetCents, intent, ignored, uninterpreted };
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
