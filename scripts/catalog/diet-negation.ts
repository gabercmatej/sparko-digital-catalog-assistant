/**
 * Negation guard for PRINTED diet labels (S8 Lead 2; same rule as Lead 4's dietNegation()).
 *
 * A regex hit such as "vegansko" only counts as a printed label when it is not negated:
 *  1. a negator (ni, niso, ne, not, non; whole words, case/diacritic-insensitive) sits <= 4 words before the hit
 *     inside the same clause (clause = text between . ; : ! ? newline; commas do NOT split, because
 *     "ni vegansko, ampak ..." is still negated and catalog lists are comma separated);
 *  2. the clause says "brez oznake" or "ne vsebuje ... oznake" (the label is explicitly absent);
 *  3. a "vsebuje" / "lahko vsebuje" / "sledi" warning sentence names an ingredient that contradicts the label.
 * "brez" alone is NOT a negator: "brez glutena" is itself the positive gluten-free label.
 * Pure, no I/O, no model calls.
 */

export type DietGuardKind = "vegan" | "vegetarian" | "lactose_free" | "gluten_free" | "sugar_free" | "bio" | "alcohol_free";

const NEGATOR_WINDOW = 4;
const NEGATORS = new Set(["ni", "niso", "ne", "not", "non"]);

const fold = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Same length as the input is NOT guaranteed after NFD, so work on a per-character fold that keeps indices. */
const foldKeep = (s: string): string => Array.from(s).map((ch) => fold(ch).slice(0, 1) || ch).join("");

const CLAUSE_BREAK = /[.;:!?\n\r]/;

function clauseBounds(text: string, at: number): [number, number] {
  let s = at;
  while (s > 0 && !CLAUSE_BREAK.test(text[s - 1])) s--;
  let e = at;
  while (e < text.length && !CLAUSE_BREAK.test(text[e])) e++;
  return [s, e];
}

/** True when a negator word sits at most 4 words before `index` in the same clause. */
export function negatedBefore(text: string, index: number): boolean {
  const [start] = clauseBounds(text, index);
  const before = foldKeep(text.slice(start, index));
  const words = before.match(/[a-z0-9]+/g) ?? [];
  return words.slice(-NEGATOR_WINDOW).some((w) => NEGATORS.has(w));
}

const NO_MARK_RES = [/\bbrez\s+oznak\p{L}*/iu, /\bne\s+vsebuje\b[^.;:!?\n]*\boznak\p{L}*/iu];

function clauseSaysNoMark(text: string, index: number): boolean {
  const [s, e] = clauseBounds(text, index);
  const clause = foldKeep(text.slice(s, e));
  return NO_MARK_RES.some((re) => re.test(clause));
}

const WARNING_RE = /(?:lahko\s+)?(?:vsebuje|vsebujejo|sledi)\b([^.;:!?\n]*)/giu;

const CONTRADICTS: Partial<Record<DietGuardKind, RegExp>> = {
  gluten_free: /\b(?:glut\w*|psenic\w*|rz\b|rzen\w*|jecmen\w*|oves\w*|pira\b|spelt\w*)/u,
  vegan: /\b(?:mlek\w*|mlecn\w*|jajc\w*|jajec\w*|jaj\w*|maslo\w*|smetan\w*|sirotk\w*|sir(?:a|u|om|i|e)?\b|med\b|meso\b|mesa\b|mesn\w*|rib(?:a|e|i|o|j\w*)\b|zelatin\w*)/u,
  vegetarian: /\b(?:meso\b|mesa\b|mesn\w*|rib(?:a|e|i|o|j\w*)\b|zelatin\w*|klobas\w*|sunk\w*)/u,
  lactose_free: /\blaktoz\w*/u,
};

/** A "vsebuje ... / lahko vsebuje sledi ..." sentence naming something that contradicts the label. */
export function warningContradicts(text: string, kind: DietGuardKind): boolean {
  const bad = CONTRADICTS[kind];
  if (!bad) return false;
  const folded = foldKeep(text);
  for (const m of folded.matchAll(WARNING_RE)) {
    if (bad.test(m[1] ?? "")) return true;
  }
  return false;
}

/** First match of `re` in `text` that survives the guard, as the trimmed verbatim span; null when none. */
export function guardedSpan(text: string, re: RegExp, kind: DietGuardKind): string | null {
  if (!text) return null;
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const g = new RegExp(re.source, flags);
  for (const m of text.matchAll(g)) {
    const span = m[0].trim();
    if (!span) continue;
    const idx = m.index ?? 0;
    if (negatedBefore(text, idx) || clauseSaysNoMark(text, idx) || warningContradicts(text, kind)) continue;
    return span;
  }
  return null;
}
