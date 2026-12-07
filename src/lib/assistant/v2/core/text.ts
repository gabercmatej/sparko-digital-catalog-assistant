/**
 * S7 core pipeline: character-level text helpers (no regular expressions, C8).
 *
 * `fold` normalises Slovenian text for comparisons (diacritics removed, lower case, single spaces). `scanNumbers`
 * finds every number in a text with its unit and money value in integer cents. `scanDates` finds printed dates
 * ("28. 10.", "28.10.2026", "3. 11. 2026"). Positions refer to the original string.
 */

export function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

export function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && ch.length > 0 && ch.toLowerCase() !== ch.toUpperCase();
}

export function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === " " || ch === " ";
}

/** Diacritics removed, lower case, whitespace collapsed to single spaces, trimmed. */
export function fold(text: string): string {
  const nfd = text.normalize("NFD");
  let out = "";
  let space = false;
  for (const ch of nfd) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x300 && code <= 0x36f) continue;
    if (isSpace(ch)) {
      space = out.length > 0;
      continue;
    }
    if (space) out += " ";
    space = false;
    out += ch.toLowerCase();
  }
  return out;
}

/** Folded words (runs of letters or digits). */
export function words(text: string): string[] {
  const f = fold(text);
  const out: string[] = [];
  let cur = "";
  for (const ch of f) {
    if (isLetter(ch) || isDigit(ch)) cur += ch;
    else if (cur) {
      out.push(cur);
      cur = "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

export type NumberToken = {
  start: number;
  end: number;
  raw: string;
  value: number;
  /** Digits after the decimal separator. */
  decimals: number;
  /** value × 100 rounded (money interpretation). */
  cents: number;
  negative: boolean;
  /** Folded unit that follows: "€", "%", or the next word ("eur", "g", "kos", "osebe"); "" if none. */
  unit: string;
  /** "€" written before the number ("€ 2,99"). */
  euroBefore: boolean;
};

function readWord(text: string, i: number): { word: string; end: number } {
  let j = i;
  while (j < text.length && isLetter(text[j])) j++;
  return { word: fold(text.slice(i, j)), end: j };
}

/** Every number in `text` that is not part of a word (B12 and 2x are kept: x is read as the unit). */
export function scanNumbers(text: string): NumberToken[] {
  const out: NumberToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (!isDigit(ch) || isLetter(text[i - 1]) || isDigit(text[i - 1])) {
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && (isDigit(text[j]) || ((text[j] === "." || text[j] === ",") && isDigit(text[j + 1])))) j++;
    const raw = text.slice(i, j);
    let intPart = raw;
    let decPart = "";
    const lastComma = raw.lastIndexOf(",");
    if (lastComma >= 0) {
      intPart = raw.slice(0, lastComma);
      decPart = raw.slice(lastComma + 1);
    } else {
      const firstDot = raw.indexOf(".");
      if (firstDot >= 0 && firstDot === raw.lastIndexOf(".") && raw.length - firstDot - 1 <= 2) {
        intPart = raw.slice(0, firstDot);
        decPart = raw.slice(firstDot + 1);
      }
    }
    let digits = "";
    for (const c of intPart) if (isDigit(c)) digits += c;
    const value = Number(digits || "0") + (decPart ? Number(decPart) / 10 ** decPart.length : 0);
    let k = j;
    let spaces = 0;
    while (k < text.length && isSpace(text[k]) && spaces < 2) {
      k++;
      spaces++;
    }
    let unit = "";
    if (text[k] === "€") unit = "€";
    else if (text[k] === "%") unit = "%";
    else if (isLetter(text[k])) unit = readWord(text, k).word;
    let b = i - 1;
    while (b >= 0 && isSpace(text[b]) && i - b <= 2) b--;
    const negative = (text[i - 1] === "-" || text[i - 1] === "−") && !isDigit(text[i - 2]) && !isLetter(text[i - 2]);
    out.push({ start: i, end: j, raw, value, decimals: decPart.length, cents: Math.round(value * 100), negative, unit, euroBefore: text[b] === "€" });
    i = j;
  }
  return out;
}

export type DateToken = { start: number; end: number; day: number; month: number; year: number | null };

function readInt(text: string, i: number, maxLen: number): { n: number; end: number } | null {
  let j = i;
  while (j < text.length && isDigit(text[j]) && j - i < maxLen) j++;
  if (j === i || isDigit(text[j])) return null;
  return { n: Number(text.slice(i, j)), end: j };
}

function skipSpaces(text: string, i: number, max: number): number {
  let j = i;
  while (j < text.length && isSpace(text[j]) && j - i < max) j++;
  return j;
}

/** Printed dates: "D. M." / "D.M." with an optional year ("D. M. YYYY", "D.M.YYYY"). A bare "D.M" is not a date. */
export function scanDates(text: string): DateToken[] {
  const out: DateToken[] = [];
  for (let i = 0; i < text.length; i++) {
    if (!isDigit(text[i]) || isDigit(text[i - 1]) || isLetter(text[i - 1]) || text[i - 1] === "," || text[i - 1] === ".") continue;
    const d = readInt(text, i, 2);
    if (!d || text[d.end] !== ".") continue;
    const ms = skipSpaces(text, d.end + 1, 1);
    const m = readInt(text, ms, 2);
    if (!m || d.n < 1 || d.n > 31 || m.n < 1 || m.n > 12) continue;
    let end = m.end;
    let year: number | null = null;
    if (text[m.end] === ".") {
      end = m.end + 1;
      const ys = skipSpaces(text, end, 1);
      const y = readInt(text, ys, 4);
      if (y && y.end - ys === 4) {
        year = y.n;
        end = y.end;
      }
    } else continue;
    out.push({ start: i, end, day: d.n, month: m.n, year });
    i = end - 1;
  }
  return out;
}

export function dateKey(day: number, month: number): string {
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Sentences: split after . ! ? followed by space and a non-digit, non-lower-case start, and at every line break. */
export function splitSentences(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  let start = 0;
  const push = (end: number) => {
    const t = text.slice(start, end);
    if (t.trim()) out.push({ start, end, text: t });
    start = end;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      push(i + 1);
      continue;
    }
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    if (!isSpace(text[i + 1])) continue;
    let k = i + 1;
    while (k < text.length && isSpace(text[k]) && text[k] !== "\n") k++;
    const next = text[k];
    if (next === undefined || next === "\n") {
      push(k);
      i = k - 1;
      continue;
    }
    if (isDigit(next) || (isLetter(next) && next === next.toLowerCase())) continue;
    push(k);
    i = k - 1;
  }
  push(text.length);
  return out;
}

/** Slovenian number words 1-100 used in quotes like "za štiri osebe" / "20 evrov" (folded forms). */
export const NUMBER_WORDS: Record<string, number> = {
  en: 1, ena: 1, eno: 1, ene: 1, enega: 1,
  dva: 2, dve: 2, dveh: 2, dvema: 2, oba: 2, obe: 2,
  tri: 3, trije: 3, treh: 3, trem: 3,
  stiri: 4, stirje: 4, stirih: 4, stirim: 4,
  pet: 5, petih: 5,
  sest: 6, sestih: 6,
  sedem: 7, sedmih: 7,
  osem: 8, osmih: 8,
  devet: 9, devetih: 9,
  deset: 10, desetih: 10,
  dvanajst: 12,
  petnajst: 15,
  dvajset: 20, dvajsetih: 20,
  trideset: 30,
  stirideset: 40,
  petdeset: 50,
  sto: 100,
};

/** Every number a text states (digits or a number word), as plain values. */
export function statedNumbers(text: string): number[] {
  const out = scanNumbers(text).map((n) => n.value);
  for (const w of words(text)) if (NUMBER_WORDS[w] !== undefined) out.push(NUMBER_WORDS[w]);
  return out;
}
