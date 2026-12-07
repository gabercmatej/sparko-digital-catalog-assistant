/**
 * Number and date extraction from Slovenian answer prose (scorer v2). Structural parsing only: the scorer grounds
 * every extracted value against the dataset / ledger, it never decides correctness from wording.
 */

export type MoneyHit = { cents: number; raw: string; index: number };
export type DateHit = { iso: string | null; day: number; month: number; year: number | null; raw: string; index: number };

const NUM = String.raw`\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[,.]\d{1,2})?`;
const CUR = String.raw`(?:€|eur(?:o|ov|a)?\b|evr(?:o|ov|a)?\b)`;
const MONEY_AFTER = new RegExp(String.raw`(?<![\d.,])(${NUM})\s?(?:${CUR})`, "giu");
const MONEY_BEFORE = new RegExp(String.raw`(?:€|eur\b)\s?(${NUM})(?![\d])`, "giu");
const CENTS = new RegExp(String.raw`(?<![\d.,])(\d{1,3})\s?(?:centov|cent|ct)\b`, "giu");

function toCents(num: string): number | null {
  let s = num;
  if (/^\d{1,3}(?:\.\d{3})+/.test(s)) s = s.replace(/\./g, "");
  s = s.replace(",", ".");
  const v = Number(s);
  if (!Number.isFinite(v)) return null;
  return Math.round(v * 100);
}

/** Every money amount in the text, in cents (overlaps between the two notations are de-duplicated by position). */
export function extractMoney(text: string): MoneyHit[] {
  const hits: MoneyHit[] = [];
  const taken = new Set<number>();
  for (const re of [MONEY_AFTER, MONEY_BEFORE]) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const numIndex = (m.index ?? 0) + m[0].indexOf(m[1]);
      if (taken.has(numIndex)) continue;
      const c = toCents(m[1]);
      if (c == null) continue;
      taken.add(numIndex);
      hits.push({ cents: c, raw: m[0], index: m.index ?? 0 });
    }
  }
  for (const m of text.matchAll(CENTS)) hits.push({ cents: Number(m[1]), raw: m[0], index: m.index ?? 0 });
  return hits.sort((a, b) => a.index - b.index);
}

const MONTHS: [RegExp, number][] = [
  [/^jan/, 1], [/^feb/, 2], [/^mar/, 3], [/^apr/, 4], [/^maj/, 5], [/^jun/, 6],
  [/^jul/, 7], [/^avg/, 8], [/^sep/, 9], [/^okt/, 10], [/^nov/, 11], [/^dec/, 12],
];
const pad = (n: number) => String(n).padStart(2, "0");

/** Dates written as ISO, `8. 12. 2026`, `8.12.`, `8. decembra 2026`, `8. dec`. Times and prices are not dates. */
export function extractDates(text: string): DateHit[] {
  const out: DateHit[] = [];
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    out.push({ iso: `${m[1]}-${m[2]}-${m[3]}`, year: +m[1], month: +m[2], day: +m[3], raw: m[0], index: m.index ?? 0 });
  }
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}))?(?![\d,])/g)) {
    const day = +m[1], month = +m[2];
    if (day < 1 || day > 31 || month < 1 || month > 12) continue;
    const year = m[3] ? +m[3] : null;
    out.push({ iso: year ? `${year}-${pad(month)}-${pad(day)}` : null, day, month, year, raw: m[0], index: m.index ?? 0 });
  }
  for (const m of text.matchAll(/(?<![\d.,])(\d{1,2})\.\s?([a-zčšž]{3,9})\.?(?:\s(\d{4}))?/giu)) {
    const word = m[2].toLowerCase();
    const mo = MONTHS.find(([re]) => re.test(word));
    if (!mo) continue;
    const day = +m[1];
    if (day < 1 || day > 31) continue;
    const year = m[3] ? +m[3] : null;
    out.push({ iso: year ? `${year}-${pad(mo[1])}-${pad(day)}` : null, day, month: mo[1], year, raw: m[0], index: m.index ?? 0 });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Does a hit denote this ISO date (year-less hits match on day + month)? */
export function dateMatches(hit: DateHit, iso: string): boolean {
  const [y, mo, d] = iso.split("-").map(Number);
  return hit.day === d && hit.month === mo && (hit.year == null || hit.year === y);
}

/** Slovenian money formatting used by the scripted engine (several notations on purpose). */
export function formatEur(cents: number, style = 0): string {
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const euros = Math.floor(abs / 100);
  const c = pad(abs % 100);
  const e = euros >= 1000 ? `${Math.floor(euros / 1000)}.${String(euros % 1000).padStart(3, "0")}` : String(euros);
  const n = `${neg ? "-" : ""}${e},${c}`;
  switch (style % 4) {
    case 1: return `${n} EUR`;
    case 2: return `€ ${n}`;
    case 3: return `${n} €`;
    default: return `${n} €`;
  }
}

const MONTH_GEN = ["januarja", "februarja", "marca", "aprila", "maja", "junija", "julija", "avgusta", "septembra", "oktobra", "novembra", "decembra"];

export function formatDate(iso: string, style = 0): string {
  const [y, m, d] = iso.split("-").map(Number);
  switch (style % 4) {
    case 1: return `${d}. ${m}.`;
    case 2: return `${d}. ${MONTH_GEN[m - 1]} ${y}`;
    case 3: return iso;
    default: return `${d}. ${m}. ${y}`;
  }
}
