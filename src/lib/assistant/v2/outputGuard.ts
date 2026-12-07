/**
 * S6 output guard — glitch tokens in model text. Generic and charset based, no phrase lists:
 *  1. Script check: a letter (\p{L}) that is not Latin (Cyrillic, Greek, CJK, Arabic …) has no place in a Slovenian
 *     answer. Common / Inherited characters (digits, punctuation, €, %, emoji, combining marks) are fine.
 *     A word that is Latin with a few confusable letters (Cyrillic "а", Greek "ο" …) is mapped back to Latin
 *     (`repairHomoglyphs`); anything else with foreign letters makes the sentence a violation.
 *  2. English fragments: closed-class English function words (the, and, is …) that are not Slovenian words, judged by
 *     density and runs inside one sentence. Capitalised title phrases (product / brand names such as »Lord of the
 *     Rings«, »Fish and Chips«, »Coca-Cola Zero«) are masked first, so a Slovenian sentence quoting one English name
 *     is never flagged.
 */

/** Letters that look like a Latin letter in another script (lowercase and uppercase). Charset table, not a word list. */
const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ӏ": "l",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I", "Ј": "J", "Ѕ": "S", "У": "Y",
  // Greek
  "ο": "o", "α": "a", "ν": "v", "ι": "i", "κ": "k", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ε": "e", "γ": "y", "η": "n", "ϲ": "c",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
};

const WORD_RE = /[\p{L}\p{M}]+/gu;
const NON_LATIN_LETTER_RE = /(?=\p{L})(?!\p{Script=Latin})./u;
const LATIN_LETTER_RE = /\p{Script=Latin}/u;
/** Units written with a Greek / micro letter (»μg«, »µm«) are legitimate. */
const MICRO_UNIT_RE = /^[μµ][gl]$|^[μµ]m$/iu;

const isForeignLetter = (ch: string): boolean => NON_LATIN_LETTER_RE.test(ch);

/** Words of the text that contain a non-Latin letter. */
function foreignWords(text: string): { word: string; index: number }[] {
  const out: { word: string; index: number }[] = [];
  for (const m of text.matchAll(WORD_RE)) {
    if (MICRO_UNIT_RE.test(m[0])) continue;
    if ([...m[0]].some(isForeignLetter)) out.push({ word: m[0], index: m.index ?? 0 });
  }
  return out;
}

/**
 * Homoglyph repair: a word that mixes Latin letters with confusable foreign letters (and nothing else foreign) gets its
 * foreign letters mapped to Latin. Whole foreign words and words with non-confusable foreign letters are left as they
 * are (the validator then drops the sentence). Length preserving.
 */
export function repairHomoglyphs(text: string): string {
  if (!/[^\u0000-ɏḀ-ỿ]/u.test(text)) return text; // pure Latin range: nothing to do
  return text.replace(WORD_RE, (w) => {
    if (MICRO_UNIT_RE.test(w)) return w;
    const chars = [...w];
    const foreign = chars.filter(isForeignLetter);
    if (!foreign.length) return w;
    const hasLatin = chars.some((c) => LATIN_LETTER_RE.test(c));
    if (!hasLatin || !foreign.every((c) => CONFUSABLES[c])) return w;
    return chars.map((c) => (isForeignLetter(c) ? CONFUSABLES[c] : c)).join("");
  });
}

// ---------------------------------------------------------------- English fragments

/** Closed-class English words that are not Slovenian words (ambiguous ones — in, on, to, a, so, do, no, me — are out). */
const EN_FUNCTION = new Set(
  ("the and is was were of with for this that these those you your its but not from have has had will can would should could " +
    "which what when where who how they their there our than then only about into also because").split(" "),
);
/** English words that never occur in Slovenian prose nor in product names: one of them is enough. */
const EN_STRONG = new Set(
  "however therefore moreover although because which would should could whether unfortunately additionally furthermore whereas".split(" "),
);
/** Domain words that extend a run of English function words (»and the price is«); never counted alone. */
const EN_CONTENT = new Set(
  ("price prices offer offers product products discount available cheap cheaper please thanks thank hello sale deal buy save " +
    "today now very just good great store").split(" "),
);

type Tok = { text: string; lower: string; index: number; cap: boolean; masked: boolean };

/** Capitalised title phrases (»Lord of the Rings«, »Fish and Chips«, »The Body Shop«) are names: mask them. */
function maskNames(toks: Tok[]): void {
  const capContent = (t: Tok) => t.cap && !EN_FUNCTION.has(t.lower);
  for (let i = 0; i < toks.length; i++) {
    if (!capContent(toks[i])) continue;
    // Extend over further capitalised words and lowercase function words that sit between two capitalised ones.
    let last = i;
    for (let j = i + 1; j < toks.length; j++) {
      if (capContent(toks[j])) last = j;
      else if (EN_FUNCTION.has(toks[j].lower) && !toks[j].cap && toks.slice(j + 1, j + 3).some(capContent)) continue;
      else break;
    }
    const first = i > 0 && toks[i - 1].lower === "the" && toks[i - 1].index >= 0 ? i - 1 : i;
    if (last > i || first < i) for (let k = first; k <= last; k++) toks[k].masked = true;
    toks[i].masked = true;
    i = last;
  }
}

/** The English fragment of a sentence (its words), or null. Letters only: numbers and punctuation do not count. */
export function englishFragment(sentence: string): string | null {
  const toks: Tok[] = [];
  for (const m of sentence.matchAll(WORD_RE)) {
    if (!LATIN_LETTER_RE.test(m[0])) continue;
    const afterApostrophe = sentence[(m.index ?? 0) - 1] === "'" || sentence[(m.index ?? 0) - 1] === "’";
    if (afterApostrophe) continue; // "it's" / "don't": the tail is not a word of its own
    toks.push({ text: m[0], lower: m[0].toLowerCase(), index: m.index ?? 0, cap: /^\p{Lu}/u.test(m[0]), masked: false });
  }
  if (toks.length < 2) {
    return toks.length === 1 && EN_STRONG.has(toks[0].lower) ? toks[0].text : null;
  }
  // The first word of a sentence is capitalised by position, not by being a name.
  if (toks[0].cap && EN_FUNCTION.has(toks[0].lower)) toks[0].cap = false;
  maskNames(toks);
  const live = toks.filter((t) => !t.masked);
  const strong = live.find((t) => EN_STRONG.has(t.lower));
  if (strong) return strong.text;
  // A run of ≥ 3 consecutive English words (function words, with domain words extending it).
  let run: Tok[] = [];
  let runFn = 0;
  const flushed = (): string | null => (run.length >= 3 && runFn >= 1 ? run.map((t) => t.text).join(" ") : null);
  for (const t of toks) {
    const en = !t.masked && (EN_FUNCTION.has(t.lower) || EN_CONTENT.has(t.lower));
    if (en) {
      run.push(t);
      if (EN_FUNCTION.has(t.lower)) runFn++;
      continue;
    }
    const hit = flushed();
    if (hit) return hit;
    run = [];
    runFn = 0;
  }
  const tail = flushed();
  if (tail) return tail;
  // Density: ≥ 2 function words, two of them adjacent, making up ≥ 30 % of the unmasked words — or ≥ 3 and ≥ 40 %.
  const fn = live.filter((t) => EN_FUNCTION.has(t.lower));
  if (fn.length < 2) return null;
  const share = fn.length / live.length;
  let adjacent = false;
  for (let i = 1; i < toks.length; i++) {
    if (!toks[i].masked && !toks[i - 1].masked && EN_FUNCTION.has(toks[i].lower) && EN_FUNCTION.has(toks[i - 1].lower)) adjacent = true;
  }
  if ((adjacent && share >= 0.3) || (fn.length >= 3 && share >= 0.4)) return fn.map((t) => t.text).join(" ");
  return null;
}

export type LanguageIssue = { raw: string; index: number; reason: string };

const REASON_SCRIPT = "stavek vsebuje črke tuje pisave – napiši ga v slovenščini, samo z latinico";
const REASON_ENGLISH = "stavek vsebuje angleške besede – napiši ga v slovenščini";

/** Glitch tokens of one sentence (empty = clean). Homoglyph-only words are not issues: `repairHomoglyphs` fixes them. */
export function languageIssues(sentence: string): LanguageIssue[] {
  const fixed = repairHomoglyphs(sentence);
  const foreign = foreignWords(fixed);
  if (foreign.length) return [{ raw: foreign[0].word.slice(0, 40), index: foreign[0].index, reason: REASON_SCRIPT }];
  const en = englishFragment(fixed);
  if (en) return [{ raw: en.slice(0, 40), index: Math.max(0, sentence.toLowerCase().indexOf(en.split(" ")[0].toLowerCase())), reason: REASON_ENGLISH }];
  return [];
}
