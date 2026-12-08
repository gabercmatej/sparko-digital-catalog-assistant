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

/** Month words (folded): full-name stems match as prefixes ("decembra", "oktobru"), abbreviations exactly. */
const MONTH_STEMS: [string, number][] = [
  ["januar", 1], ["februar", 2], ["marec", 3], ["marc", 3], ["april", 4], ["junij", 6], ["julij", 7], ["avgust", 8], ["august", 8],
  ["septemb", 9], ["oktob", 10], ["novemb", 11], ["decemb", 12],
];
const MONTH_EXACT: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, maj: 5, maja: 5, maju: 5, majem: 5, jun: 6, jul: 7, avg: 8, aug: 8, sep: 9, sept: 9, okt: 10, nov: 11, dec: 12,
};

/** Month number of a folded word ("decembra" → 12, "okt" → 10), or null. */
export function monthOf(word: string): number | null {
  if (MONTH_EXACT[word] !== undefined) return MONTH_EXACT[word];
  for (const [stem, m] of MONTH_STEMS) if (word.startsWith(stem)) return m;
  return null;
}

/** "D. <month>" / "D <month>" with an optional year ("24. decembra", "3. nov. 2026"); null when no month word follows. */
function monthNameDate(text: string, i: number, d: { n: number; end: number }): DateToken | null {
  let k = d.end;
  if (text[k] === ".") k++;
  const ws = skipSpaces(text, k, 2);
  if (ws === k && text[d.end] !== ".") return null;
  if (!isLetter(text[ws])) return null;
  const w = readWord(text, ws);
  const month = text[d.end] === "." ? monthOf(w.word) : MONTH_EXACT[w.word] === undefined ? monthOf(w.word) : null;
  if (month === null || d.n < 1 || d.n > 31) return null;
  let end = w.end;
  if (text[end] === ".") end++;
  let year: number | null = null;
  const ys = skipSpaces(text, end, 2);
  const y = readInt(text, ys, 4);
  if (y && y.end - ys === 4) {
    year = y.n;
    end = y.end;
  }
  return { start: i, end, day: d.n, month, year };
}

/**
 * Printed dates: "D. M." / "D.M." with an optional year ("D. M. YYYY", "D.M.YYYY") and dates with a month word
 * ("24. decembra", "3. nov. 2026"; review M5). A bare "D.M" is not a date.
 */
export function scanDates(text: string): DateToken[] {
  const out: DateToken[] = [];
  for (let i = 0; i < text.length; i++) {
    if (!isDigit(text[i]) || isDigit(text[i - 1]) || isLetter(text[i - 1]) || text[i - 1] === "," || text[i - 1] === ".") continue;
    const d = readInt(text, i, 2);
    if (!d) continue;
    const named = monthNameDate(text, i, d);
    if (named) {
      out.push(named);
      i = named.end - 1;
      continue;
    }
    if (text[d.end] !== ".") continue;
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

const UNITS: Record<string, number> = { en: 1, ena: 1, dva: 2, dve: 2, tri: 3, stiri: 4, pet: 5, sest: 6, sedem: 7, osem: 8, devet: 9 };
const UNIT_FORMS: Record<string, number> = {
  ...UNITS, eno: 1, ene: 1, enega: 1, enem: 1, enim: 1, dveh: 2, dvema: 2, trije: 3, treh: 3, trem: 3, tremi: 3, stirje: 4, stirih: 4, stirim: 4,
  petih: 5, petim: 5, sestih: 6, sedmih: 7, osmih: 8, devetih: 9, deset: 10, desetih: 10,
};
const TEEN_BASE: Record<string, number> = { e: 11, ena: 11, dva: 12, tri: 13, stiri: 14, pet: 15, ses: 16, sest: 16, sedem: 17, osem: 18, devet: 19 };
const TENS: Record<string, number> = { dvajset: 20, trideset: 30, stirideset: 40, petdeset: 50, sestdeset: 60, sedemdeset: 70, osemdeset: 80, devetdeset: 90 };

function stripIh(w: string): string {
  return w.endsWith("ih") ? w.slice(0, -2) : w;
}

/**
 * Value of one folded Slovenian number word 1-999 ("dvanajst" 12, "petdeset" 50, "enaindvajset" 21, "dvesto" 200),
 * or null. "oba"/"obe" (both) are not numbers here.
 */
export function numberWordValue(word: string): number | null {
  if (UNIT_FORMS[word] !== undefined) return UNIT_FORMS[word];
  const w = stripIh(word);
  if (w.endsWith("najst")) {
    const base = w.slice(0, -5);
    return TEEN_BASE[base] ?? null;
  }
  if (TENS[w] !== undefined) return TENS[w];
  const inAt = w.indexOf("in");
  if (inAt > 0) {
    const u = UNITS[w.slice(0, inAt)];
    const t = TENS[w.slice(inAt + 2)];
    if (u !== undefined && t !== undefined) return t + u;
  }
  if (w.endsWith("sto")) {
    const head = w.slice(0, -3);
    if (!head) return 100;
    const h = head === "dve" ? 2 : UNITS[head];
    if (h !== undefined && h > 1) return h * 100;
  }
  return null;
}

const ORDINAL_STEMS: Record<string, number> = { prv: 1, drug: 2, tretj: 3, cetrt: 4, pet: 5, sest: 6, sedm: 7, osm: 8, devet: 9, deset: 10 };

/**
 * Day of month (1-31) of a folded genitive ordinal word: "devetega" 9, "sestnajstega" 16, "dvajsetega" 20,
 * "enaindvajsetega" 21; null otherwise ("enega" is a cardinal, not a day).
 */
export function ordinalDayValue(word: string): number | null {
  if (!word.endsWith("ega")) return null;
  const w = word.slice(0, -3);
  const v = ORDINAL_STEMS[w] ?? (w.endsWith("najst") || w.endsWith("set") ? numberWordValue(w) : null);
  return v !== null && v >= 1 && v <= 31 ? v : null;
}

/**
 * Number words followed by a money or percent unit ("dvanajst evrov", "petdeset odstotkov", "sto dvajset evrov"),
 * as number tokens (review H3). A number word without such a unit is not returned.
 */
/** A run of number words starting at `i` ("dvajset pet", "sto dvajset"), or null. */
function readNumberWords(text: string, i: number): { value: number; end: number } | null {
  let value: number | null = null;
  let j = i;
  let end = i;
  for (;;) {
    const w = readWord(text, j);
    const v = w.word ? numberWordValue(w.word) : null;
    if (v === null || (value !== null && !(value % 100 === 0 && v < 100))) break;
    value = (value ?? 0) + v;
    end = w.end;
    j = skipSpaces(text, w.end, 2);
    if (!isLetter(text[j])) break;
  }
  return value === null ? null : { value, end };
}

/** "… evra (in) šestdeset centov" after a euro amount in words: the cents, and where the cent words end. */
function centsAfter(text: string, unitEnd: number): { cents: number; end: number } | null {
  let k = skipSpaces(text, unitEnd, 2);
  const conj = readWord(text, k);
  if (conj.word === "in") k = skipSpaces(text, conj.end, 2);
  const n = readNumberWords(text, k);
  if (!n || n.value >= 100) return null;
  const u = readWord(text, skipSpaces(text, n.end, 2));
  return u.word.startsWith("cent") ? { cents: n.value, end: n.end } : null;
}

export function scanNumberWords(text: string): NumberToken[] {
  const out: NumberToken[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isLetter(text[i]) || isLetter(text[i - 1])) {
      i++;
      continue;
    }
    const n = readNumberWords(text, i);
    if (!n) {
      i = readWord(text, i).end;
      continue;
    }
    const { value, end } = n;
    const k = skipSpaces(text, end, 2);
    const unitWord = isLetter(text[k]) ? readWord(text, k) : { word: "", end: k };
    const unit = unitWord.word;
    const euros = unit.startsWith("evr") || unit.startsWith("eur");
    const money = euros || unit.startsWith("cent");
    const percent = unit.startsWith("odstot") || unit.startsWith("procent");
    // "dva evra in šestdeset centov" is one amount: 2,60 €
    const tail = euros ? centsAfter(text, unitWord.end) : null;
    if (tail) {
      out.push({ start: i, end: tail.end, raw: text.slice(i, tail.end), value: value + tail.cents / 100, decimals: 2, cents: value * 100 + tail.cents, negative: false, unit, euroBefore: false });
      i = tail.end;
      continue;
    }
    if (money || percent)
      out.push({ start: i, end, raw: text.slice(i, end), value, decimals: 0, cents: value * 100, negative: false, unit: percent ? "%" : unit, euroBefore: false });
    i = end;
  }
  return out;
}
