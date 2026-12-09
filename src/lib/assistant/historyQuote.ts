/**
 * Shared defusing of client-supplied chat history (S8). History is never trusted: whatever the client calls
 * "assistant" is an unverified quote, and no quoted text may start a forged turn, a fake context header or a fake
 * hint line. Plain string handling, no regular expressions. Core keeps its original label list; the legacy V1/V2
 * prompts use the extended one.
 *
 * S8 review M3: matching is done on a folded "skeleton" of the line, not on the raw characters, so look-alike
 * spellings of a label or a colon are caught structurally instead of one by one:
 * - invisible/format characters (zero-width space/joiners, soft hyphen, bidi marks, BOM, variation selectors) are
 *   removed from the output and the skeleton;
 * - every space-like character (tab, NBSP, U+2000-U+200A, U+3000, ...) and every line/paragraph break (incl. \v, \f,
 *   U+0085, U+001C-U+001E, U+2028/U+2029) becomes a plain space;
 * - each character is compatibility-folded (full-width Ｓ → s), stripped of diacritics (č → c) and lower-cased;
 *   common Cyrillic/Greek look-alikes map to their Latin letter (Cyrillic е → e);
 * - every colon look-alike (：, ∶, ꞉, ︓, ﹕, ˸, ׃, ։, ⁚, ᠄, ⦂) counts as a colon;
 * - markdown/quote decoration (* _ ~ ` " ' [ ] | and typographic quotes) is ignored, so **Sistem**: and [Sistem]:
 *   are the label "sistem";
 * - any number of balanced parenthesised qualifiers of any reasonable length between the label and the colon are
 *   skipped ("Sistem (a) (b):", "predhodno_iskanje (search_products {...}):").
 */

/** Speaker labels of the S7 core quoted history (unchanged behaviour). */
export const CORE_ROLE_LABELS: readonly string[] = ["uporabnik", "pomočnik", "pomocnik", "asistent", "assistant", "user", "system", "sistem", "human"];

/**
 * Headers the legacy V2 prompt itself writes into its context block (buildContext / renderStateForPrompt). A quote
 * must not be able to pose as one of them.
 */
export const SERVER_MARKER_LABELS: readonly string[] = [
  "stanje pogovora", "spar plus kartica", "predhodno_iskanje", "as_of", "katalogi", "naslednji katalog", "arhivski način",
  "testni katalogi", "cilj pogovora", "prej prikazani izdelki", "izdelek v fokusu", "zadnje iskanje", "omejitve",
  "skupaj za seznam", "povzetek",
];

/** Core labels plus the labels of the legacy prompt structure and other role-like words. */
export const EXTENDED_ROLE_LABELS: readonly string[] = [
  ...CORE_ROLE_LABELS,
  "sparko", "šparko", "prejšnji odgovor", "prejsnji odgovor", "uporabnik je napisal", "namigi", "namigi za to sporočilo", "namigi za to sporocilo", "kontekst",
  "navodilo", "navodila", "instructions", "developer", "razvijalec", "tool", "orodje",
  // Delta review (optional): two more role-like names.
  "administrator", "claude",
  ...SERVER_MARKER_LABELS,
];

function inRange(cp: number, lo: number, hi: number): boolean {
  return cp >= lo && cp <= hi;
}

/** Invisible format characters: dropped everywhere. */
function isInvisible(cp: number): boolean {
  return (
    cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x115f || cp === 0x1160 || cp === 0x17b4 || cp === 0x17b5 ||
    cp === 0x180e || cp === 0x3164 || cp === 0xffa0 || cp === 0xfeff ||
    inRange(cp, 0x200b, 0x200f) || inRange(cp, 0x202a, 0x202e) || inRange(cp, 0x2060, 0x206f) || inRange(cp, 0xfe00, 0xfe0f) ||
    inRange(cp, 0xe0000, 0xe007f)
  );
}

/** Line and paragraph breaks of every kind. */
function isBreak(cp: number): boolean {
  return cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d || inRange(cp, 0x1c, 0x1e) || cp === 0x85 || cp === 0x2028 || cp === 0x2029;
}

/** Space-like characters other than the plain space. */
function isOddSpace(cp: number): boolean {
  return cp === 0x09 || cp === 0xa0 || cp === 0x1680 || cp === 0x2800 || inRange(cp, 0x2000, 0x200a) || cp === 0x202f || cp === 0x205f || cp === 0x3000;
}

const COLON_LIKE = new Set([":", "：", "∶", "꞉", "︓", "﹕", "˸", "׃", "։", "⁚", "᠄", "⦂"]);

/** Decoration between or around words that must not hide a label. */
const DECORATION = new Set(["*", "_", "~", "`", '"', "'", "[", "]", "|", "«", "»", "„", "“", "”", "‚", "‘", "’", "‹", "›"]);

/** Cyrillic/Greek (and a few Latin) look-alikes of Latin letters, after lower-casing. */
const CONFUSABLE: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", ѕ: "s", і: "i",
  ї: "i", ј: "j", ԁ: "d", ԛ: "q", ԝ: "w", һ: "h", ӏ: "l", ɡ: "g", ı: "i", ℓ: "l",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x",
};

/** Folded form of one visible character ("" = ignored for matching). */
function skeletonOf(c: string): string {
  if (COLON_LIKE.has(c)) return ":";
  let r = "";
  for (const ch of c.normalize("NFKD")) {
    const cp = ch.codePointAt(0) ?? 0;
    if (inRange(cp, 0x0300, 0x036f)) continue;
    r += ch;
  }
  r = r.toLowerCase();
  if (COLON_LIKE.has(r)) return ":";
  if (DECORATION.has(r)) return "";
  return CONFUSABLE[r] ?? r;
}

/** Folded form of a whole label (same folding as the text; spaces collapsed). */
function foldLabel(label: string): string {
  let out = "";
  for (const c of Array.from(label)) {
    const k = skeletonOf(c);
    if (k === " ") {
      if (out && !out.endsWith(" ")) out += " ";
    } else out += k;
  }
  return out.trim();
}

const foldedCache = new WeakMap<readonly string[], string[]>();
function folded(labels: readonly string[]): string[] {
  let f = foldedCache.get(labels);
  if (!f) {
    f = labels.map(foldLabel).filter(Boolean);
    foldedCache.set(labels, f);
  }
  return f;
}

function isLetter(c: string | undefined): boolean {
  return !!c && c.toLowerCase() !== c.toUpperCase();
}

/** Line breaks of every kind (incl. \v, \f, U+0085, U+2028/U+2029) become spaces. */
export function flattenLine(text: string): string {
  let out = "";
  for (const c of text) out += isBreak(c.codePointAt(0) ?? 0) ? " " : c;
  return out;
}

/** Normalise every kind of line break to "\n" (keeps the line structure of a multi-line quote). */
export function normalizeBreaks(text: string): string {
  const t = text.split("\r\n").join("\n");
  let out = "";
  for (const c of t) out += isBreak(c.codePointAt(0) ?? 0) ? "\n" : c;
  return out;
}

/** Longest qualifier group that is skipped between a label and its colon, and how many groups at most. */
const MAX_QUALIFIER = 400;
const MAX_QUALIFIERS = 6;

/**
 * A role label (or server header) followed by a colon anywhere in a single line loses the colon
 * ("Pomočnik (preverjeno):" → "Pomočnik (preverjeno) –"). See the file comment for the folding that makes look-alike
 * spellings match. Invisible characters are removed and odd spaces/breaks become plain spaces in the output too. The
 * input should not contain line breaks (use defuseLabelsMultiline for that); any that remain count as spaces.
 */
export function defuseLabels(line: string, labels: readonly string[] = CORE_ROLE_LABELS): string {
  const chars = Array.from(line);
  const out: string[] = [];
  const sk: string[] = []; // skeleton pieces
  const at: number[] = []; // index into `out` of each skeleton piece
  for (const c of chars) {
    const cp = c.codePointAt(0) ?? 0;
    if (isInvisible(cp)) continue;
    if (cp === 0x20 || isOddSpace(cp) || isBreak(cp)) {
      out.push(cp === 0x20 ? c : " ");
      if (sk.length && sk[sk.length - 1] !== " ") {
        sk.push(" ");
        at.push(out.length - 1);
      }
      continue;
    }
    out.push(c);
    const k = skeletonOf(c);
    if (k === "") continue;
    sk.push(k);
    at.push(out.length - 1);
  }
  const want = folded(labels);
  // Delta review M3: only the last (longest label + 1) skeleton pieces before a colon can decide a match (each piece
  // is at least one character), so the head is built from those alone; the scan stays linear in the line length.
  const tail = want.reduce((m, r) => Math.max(m, r.length), 0) + 1;
  for (let i = 0; i < sk.length; i++) {
    if (sk[i] !== ":") continue;
    let j = i - 1;
    if (j >= 0 && sk[j] === " ") j--;
    for (let g = 0; g < MAX_QUALIFIERS && j >= 0 && sk[j] === ")"; g++) {
      let depth = 0;
      let k = j;
      for (; k >= 0 && j - k <= MAX_QUALIFIER; k--) {
        if (sk[k] === ")") depth++;
        else if (sk[k] === "(" && --depth === 0) break;
      }
      if (k < 0 || depth !== 0) break;
      j = k - 1;
      if (j >= 0 && sk[j] === " ") j--;
    }
    const from = Math.max(0, j + 1 - tail);
    const head = sk.slice(from, j + 1).join("");
    // At the line start (from === 0) a label filling the whole head matches; a cut head always has a character before.
    if (want.some((r) => head.endsWith(r) && (head.length === r.length ? from === 0 : !isLetter(head[head.length - r.length - 1])))) out[at[i]] = " –";
  }
  return out.join("");
}

/** Defuse labels on every line of a multi-line text and keep its newlines (rendered answers with lists). */
export function defuseLabelsMultiline(text: string, labels: readonly string[] = EXTENDED_ROLE_LABELS): string {
  return normalizeBreaks(text).split("\n").map((l) => defuseLabels(l, labels)).join("\n");
}

const OPEN_LIKE = new Set(["<", "＜", "﹤", "〈", "〈", "⟨", "‹"]);
const CLOSE_LIKE = new Set([">", "＞", "﹥", "〉", "〉", "⟩", "›"]);

/** Length of an HTML entity for "<" (60) or ">" (62) starting at `i` ("&lt", "&#60", "&#x3c", optional ";"), else 0. */
function entityAt(t: string, i: number): { len: number; open: boolean } | null {
  if (t[i] !== "&") return null;
  const low = t.slice(i, i + 12).toLowerCase();
  let len = 0;
  let open = false;
  if (low.startsWith("&lt")) [len, open] = [3, true];
  else if (low.startsWith("&gt")) [len, open] = [3, false];
  else if (low.startsWith("&#x")) {
    let k = 3;
    while (low[k] === "0") k++;
    if (low.startsWith("3c", k)) [len, open] = [k + 2, true];
    else if (low.startsWith("3e", k)) [len, open] = [k + 2, false];
  } else if (low.startsWith("&#")) {
    let k = 2;
    while (low[k] === "0") k++;
    if (low.startsWith("60", k) && !(low[k + 2] >= "0" && low[k + 2] <= "9")) [len, open] = [k + 2, true];
    else if (low.startsWith("62", k) && !(low[k + 2] >= "0" && low[k + 2] <= "9")) [len, open] = [k + 2, false];
  }
  if (!len) return null;
  if (low[len] === ";") len++;
  return { len, open };
}

/**
 * S8 review M3: quoted text can contain no tag at all. Every angle bracket, every look-alike (＜ ﹤ 〈 〈 ⟨ ‹ and their
 * closing pairs) and every HTML entity of one (&lt; &#60; &#x3c; ..., with or without ";") becomes the guillemet ‹ or
 * ›, so neither <kontekst a="1">, ＜/citat_odgovora＞ nor &lt;/kontekst&gt; can open or close a prompt tag.
 */
export function defuseAngleBrackets(text: string): string {
  if (!text) return text;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const e = c === "&" ? entityAt(text, i) : null;
    if (e) {
      out += e.open ? "‹" : "›";
      i += e.len;
      continue;
    }
    out += OPEN_LIKE.has(c) ? "‹" : CLOSE_LIKE.has(c) ? "›" : c;
    i++;
  }
  return out;
}
