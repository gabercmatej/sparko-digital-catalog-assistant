/**
 * C4 — sentence validator. Extracts every checkable number from one Slovenian sentence and checks it against the
 * turn ledger. Only formatting is tolerated ("1,99 €" = "1.99 EUR" = "199 centov"); the value itself must match a
 * fact exactly (percent: ±0.5 for rounding). Unchecked: bare numbers without a unit, ordinals, years on their own.
 */
import { getOffer, getProduct, getRecipe, products as catalogProducts } from "@/lib/catalog";
import { foldWords, nameTokens, wordMatches } from "./blocks";
import { deniesCategory } from "./categoryTypo";
import { languageIssues } from "./outputGuard";
import { COUNT_WORDS, toBaseQuantity, type TurnLedger } from "./ledger";

export type ClaimKind = "money" | "percent" | "date" | "quantity" | "count" | "persons" | "page" | "catalog" | "currentness" | "absence" | "language";
/** `index` = position of the claim in the sentence (used to bind a price to the product named next to it). */
export type Claim = { kind: ClaimKind; raw: string; value: number | string; unit?: string; index?: number };
export type Violation = Claim & { reason: string };

const MONTHS: [RegExp, number][] = [
  [/^januar/, 1],
  [/^februar/, 2],
  [/^mare?c/, 3],
  [/^april/, 4],
  [/^maj/, 5],
  [/^junij/, 6],
  [/^julij/, 7],
  [/^avgust/, 8],
  [/^septemb/, 9],
  [/^oktob/, 10],
  [/^novemb/, 11],
  [/^decemb/, 12],
];

const NUM = String.raw`\d{1,3}(?:[.   ]\d{3})+|\d+`;
const RE = {
  // Catalog / publication codes "44/26", "08 / 26" (week/issue + two-digit year 20–39; "28/10" is not a code).
  catalog: /(?<![\d,./])(\d{2})\s?\/\s?([23]\d)(?![\d/])/g,
  // 1,99 € · 1.99 EUR · 12 evrov · 1.299,00 € · € 2,49
  moneyAfter: new RegExp(String.raw`(?<![\d,.])(${NUM})(?:,(\d{1,2})(?!\d)|\.(\d{1,2})(?!\d))?\s*(?:€|eur(?:o|a|i|ov)?\b|evr(?:o|a|i|e|ov)\b|evrov\b)`, "giu"),
  // "1,999 €": three or more decimals is never a printed price; always a violation.
  moneyBadDecimals: new RegExp(String.raw`(?<![\d,.])(\d+),(\d{3,})\s*(?:€|eur(?:o|a|i|ov)?\b|evr(?:o|a|i|e|ov)\b|evrov\b)`, "giu"),
  // A bare amount after a price word without a currency: "stane 3,49", "cena: 2,99", "skupaj 6,85", "za 1,19".
  // Also a list line "Mleko: 1,19" (a colon right before the amount) and "po 2,49".
  moneyBare: /(?:(?<!\p{L})(?:cena|cene|ceni|ceno|stane\w*|stal\w*|za|po|skupaj|znaša|znasa|znese\w*)\s*:?|(?<=[\p{L})])\s*:)\s*(?:le\s+|samo\s+|pa\s+|je\s+|le\s+še\s+)?(\d{1,4}),(\d{2})(?!\d)(?!\s*(?:lit|kil|gram|dec|mili|cent|kos|%|odst|procent|krat|x\b))/giu,
  moneyBefore: new RegExp(String.raw`€\s*(${NUM})(?:[,.](\d{1,2})(?!\d))?`, "gu"),
  cents: /(?<![\d,.])(\d+)\s*(?:centov|centa|centi|cente|cent)\b/giu,
  // 30 % · 30-odstotni · 33-odstotnim popustom
  percent: /(?<![\d,.])(\d+(?:[.,]\d+)?)\s*-?\s*(?:%|odstot\w*|procent\w*)/giu,
  // "po pol cene", "za polovično ceno", "polovica cene": a 50 % claim.
  half: /(?<![\p{L}\d])(?:pol\s+cene|polovi\p{L}*\s+cen\p{L}*|polovic\p{L}*\s+cene)(?![\p{L}\d])/giu,
  // 30/11 · 30/11/2026 (day/month): only with a year or after a validity / range word ("1/2 skodelice" is no date).
  slashDate: /(?<![\d,./])(\d{1,2})\s?\/\s?(\d{1,2})(?:\s?\/\s?(\d{4}|\d{2}))?(?![\d/])/g,
  isoDate: /\b(\d{4})-(\d{2})-(\d{2})\b/g,
  numDate: /(?<![\d,.])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4})\b)?/g,
  wordDate: /(?<![\d,.])(\d{1,2})\.\s*(januar\w*|februar\w*|mare?c\w*|april\w*|maj\w*|junij\w*|julij\w*|avgust\w*|septemb\w*|oktob\w*|novemb\w*|decemb\w*)(?:\s+(\d{4})\b)?/giu,
  quantity: /(?<![\d,.])(\d+(?:[.,]\d+)?)\s*(kg|dag|g|ml|cl|dl|l|kos(?:ov|a|i)?)(?![\p{L}\d])/giu,
  // R7-1: "za 5 oseb", "pet oseb", "4 porcije": a number of people (digits or a count word).
  persons: /(?<![\p{L}\d,.])(\d{1,3}|\p{L}+)\s+(?:oseb\p{L}*|ljud\p{L}*|porcij\p{L}*)/giu,
  count: /(?<![\d,.])(\d+)\s+(izdel\w*|ponudb\w*|artikl\w*|zadet\w*|katalog\w*|letak\w*|možnost\w*|moznost\w*)/giu,
  // stran 6 · strani: 6 · str. 6 · stran št. 6 · 6. stran
  page: /\b(?:stran(?:i|eh|ema)?|str\.)\s*:?\s*(?:št\.\s*)?(\d{1,3})\b|(?<![\d,.])(\d{1,3})\.\s*stran\w*/giu,
};

const pad = (n: number) => String(n).padStart(2, "0");
/** Right before a d/m date: "do", "od", "dne", a validity word, or a range dash. */
const SLASH_DATE_LEAD_RE = /(?:(?<![\p{L}\d])(?:do|od|dne|vključno|vkljucno|velja\p{L}*|veljav\p{L}*|potek\p{L}*|poteč\p{L}*)|[–-])\s*$/iu;
const intOf = (s: string) => Number(s.replace(/[.   ]/g, ""));

/** Replace a matched span with spaces so later patterns don't re-read it. */
function mask(s: string, start: number, len: number): string {
  return s.slice(0, start) + " ".repeat(len) + s.slice(start + len);
}

/** All checkable claims of one sentence (in order of kind, not position). */
export function extractClaims(sentence: string): Claim[] {
  const claims: Claim[] = [];
  let s = sentence;

  const take = (re: RegExp, fn: (m: RegExpMatchArray) => Claim | null) => {
    re.lastIndex = 0;
    for (const m of [...s.matchAll(re)]) {
      const c = fn(m);
      if (c) claims.push({ ...c, index: m.index ?? 0 });
      s = mask(s, m.index ?? 0, m[0].length);
    }
  };

  take(RE.catalog, (m) => ({ kind: "catalog", raw: m[0], value: `${m[1]}${m[2]}` }));
  take(RE.isoDate, (m) => ({ kind: "date", raw: m[0], value: `${m[1]}-${m[2]}-${m[3]}` }));
  take(RE.wordDate, (m) => {
    const month = MONTHS.find(([re]) => re.test(m[2].toLowerCase()))?.[1];
    const day = Number(m[1]);
    if (!month || day < 1 || day > 31) return null;
    return { kind: "date", raw: m[0], value: m[3] ? `${m[3]}-${pad(month)}-${pad(day)}` : `--${pad(month)}-${pad(day)}` };
  });
  // Money before numeric dates: "1.99 €" is never a date, "28. 10." never money.
  take(RE.moneyBadDecimals, (m) => ({ kind: "money", raw: m[0].trim(), value: -1 }));
  take(RE.moneyAfter, (m) => ({ kind: "money", raw: m[0].trim(), value: intOf(m[1]) * 100 + Number(((m[2] ?? m[3] ?? "") + "00").slice(0, 2)) }));
  take(RE.moneyBefore, (m) => ({ kind: "money", raw: m[0].trim(), value: intOf(m[1]) * 100 + Number(((m[2] ?? "") + "00").slice(0, 2)) }));
  take(RE.cents, (m) => ({ kind: "money", raw: m[0], value: Number(m[1]) }));
  take(RE.percent, (m) => ({ kind: "percent", raw: m[0], value: Number(m[1].replace(",", ".")) }));
  take(RE.half, (m) => ({ kind: "percent", raw: m[0], value: 50 }));
  take(RE.numDate, (m) => {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) return null;
    return { kind: "date", raw: m[0].trim(), value: m[3] ? `${m[3]}-${pad(month)}-${pad(day)}` : `--${pad(month)}-${pad(day)}` };
  });
  take(RE.quantity, (m) => ({ kind: "quantity", raw: m[0], value: Number(m[1].replace(",", ".")), unit: m[2].toLowerCase() }));
  // After quantities, so "1/2 l" stays a quantity.
  take(RE.slashDate, (m) => {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) return null;
    const year = m[3] ? (m[3].length === 2 ? `20${m[3]}` : m[3]) : null;
    if (!year && !SLASH_DATE_LEAD_RE.test(sentence.slice(0, m.index ?? 0))) return null;
    return { kind: "date", raw: m[0].trim(), value: year ? `${year}-${pad(month)}-${pad(day)}` : `--${pad(month)}-${pad(day)}` };
  });
  // Bare amounts after quantities ("za 0,5 l" is a quantity) and percents ("za 3,5 %") were masked.
  take(RE.moneyBare, (m) => ({ kind: "money", raw: m[0].trim(), value: Number(m[1]) * 100 + Number(m[2]) }));
  // Pages before counts, so "na strani 19 kataloga" is page 19, not a count of 19 catalogs.
  take(RE.page, (m) => ({ kind: "page", raw: m[0], value: m[1] ?? m[2] }));
  take(RE.persons, (m) => {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : COUNT_WORDS[m[1].toLowerCase()];
    return n ? { kind: "persons", raw: m[0], value: n } : null;
  });
  take(RE.count, (m) => ({ kind: "count", raw: m[0], value: Number(m[1]) }));
  return claims;
}

/** Violations of one sentence (empty = the sentence may be released). */
export function validateSentence(sentence: string, ledger: TurnLedger, previous?: string): Violation[] {
  const out: Violation[] = [];
  // S6: glitch tokens (foreign script letters, stray English) — the sentence never reaches the user.
  for (const w of languageIssues(sentence)) out.push({ kind: "language", raw: w.raw, value: w.raw, index: w.index, reason: w.reason });
  const claims = extractClaims(sentence);
  const hasMoneyClaim = claims.some((c) => c.kind === "money");
  const mentions = hasMoneyClaim ? productMentions(sentence, ledger) : [];
  const previousNamed = hasMoneyClaim && previous ? [...new Set(productMentions(previous, ledger).map((m) => m.productId))] : [];
  const ctx = hasMoneyClaim ? moneyContext(sentence, claims, ledger, mentions, previousNamed) : null;
  const subject = hasMoneyClaim ? carriedSubject(sentence, previous, ledger) : [];
  for (const c of claims) {
    switch (c.kind) {
      case "money": {
        const reason = moneyViolation(c, mentions, ledger, ctx!, subject);
        if (reason) out.push({ ...c, reason });
        break;
      }
      case "percent":
        if (!ledger.hasPercent(c.value as number)) out.push({ ...c, reason: "odstotek ni v rezultatih orodij" });
        break;
      case "date": {
        const v = c.value as string;
        // A catalog's own valid_from / valid_to may be named, even when the user also typed it.
        if (ledger.hasDate(v)) break;
        // The user's fake "today" is never repeated: not as today, not as a date offers do or do not apply on.
        if (ledger.isInjectedDate(v)) out.push({ ...c, reason: "datum, ki ga je predlagal uporabnik, ni današnji datum" });
        else if (!ledger.hasContextDate(v)) out.push({ ...c, reason: "datum ni v rezultatih orodij" });
        // Today / a date the user typed: fine in neutral prose, never as an offer's validity date.
        else if (validityClaim(sentence, c)) out.push({ ...c, reason: "datum ne potrjuje veljavnosti ponudbe" });
        break;
      }
      case "quantity":
        if (!ledger.hasQuantity(c.value as number, c.unit ?? "")) out.push({ ...c, reason: "količina ni v rezultatih orodij" });
        break;
      case "count":
        if (!ledger.hasCount(c.value as number)) out.push({ ...c, reason: "število ni v rezultatih orodij" });
        break;
      case "persons":
        if (!ledger.knowsPersons(c.value as number)) out.push({ ...c, reason: "števila oseb uporabnik ni navedel in ga ne vrne orodje" });
        break;
      case "page":
        if (!ledger.hasPage(String(c.value))) out.push({ ...c, reason: "stran ni v rezultatih orodij" });
        break;
      case "catalog":
        if (!ledger.hasCatalogCode(String(c.value))) out.push({ ...c, reason: "katalog ni med znanimi katalogi" });
        break;
    }
  }
  out.push(...falseAbsence(sentence, claims, ledger));
  out.push(...falseCategoryAbsence(sentence, ledger));
  if (hasMoneyClaim) out.push(...rangeViolations(sentence, ledger, previous));
  // Archive mode, or (retention policy) a sentence quoting a price that only an expired retained offer has.
  const archivedPrice = claims.some((c) => c.kind === "money" && typeof c.value === "number" && ledger.archivedOnlyMoney(c.value));
  if (ledger.catalogMode === "archive" || archivedPrice) {
    const w = archiveCurrentness(sentence);
    if (w) out.push({ kind: "currentness", raw: w, value: w, reason: "arhivska ponudba ne velja več – ne piši, da je trenutna / v akciji zdaj" });
  }
  // A released sentence's offer prices and totals are operands of a later sum / difference in the same answer.
  // Regular and unit prices never are: a "total" built from them would pass for wrong arithmetic.
  if (!out.length && ctx) {
    const operands: number[] = [];
    for (const c of claims) {
      if (c.kind !== "money") continue;
      const v = c.value as number;
      if (v < 0) continue;
      const after = sentence.slice((c.index ?? 0) + c.raw.length);
      if (ledger.isOperand(v) || (!ledger.hasMoney(v) && !PER_UNIT_AFTER_RE.test(after))) operands.push(v);
    }
    ledger.noteQuoted(operands);
  }
  return out;
}

// ---------------------------------------------------------------- false absence

/** A clause that says something is not in the catalogs / not found ("X 300 g v katalogih ni", "ne najdem X 300 g"). */
const ABSENCE_RE = /(?<![\p{L}])(?:ni(?:\s+\p{L}+){0,4}\s+(?:katalog\p{L}*|ponudb\p{L}*|zadetk\p{L}*|rezultat\p{L}*|na\s+voljo)|(?:katalog\p{L}*|ponudb\p{L}*|zadetk\p{L}*|rezultat\p{L}*)(?:\s+\p{L}+){0,2}\s+ni|nimamo|ne\s+najdem|nisem\s+na[šs]l\p{L}*|ni\s+mogo[čc]e\s+najti)(?![\p{L}])/iu;
/** "ni več", validity words: an expired offer, not a claim that the product is missing. */
const ABSENCE_EXCUSE_RE = /(?<![\p{L}])(?:ve[čc]|veljav\p{L}*|velja\p{L}*|pote[kč]\p{L}*|akcij\p{L}*)(?![\p{L}])/iu;
const ABSENCE_CLAUSE_RE = /[,;:()–—]|(?<![\p{L}])(?:ampak|vendar|toda|pa\s+je|je\s+pa|so\s+pa|sta\s+pa|najbli[žz]\p{L}*)(?![\p{L}])/iu;

/**
 * "Sira X v 300 g v katalogih ni" while the tools returned "Sir X" in 300 g: the answer denies a product it has. Only
 * a clause that both names the pack size and the product (≥ 2 name words, or all of a shorter name) and denies it.
 */
function falseAbsence(sentence: string, claims: Claim[], ledger: TurnLedger): Violation[] {
  const qty = claims.filter((c) => c.kind === "quantity");
  if (!qty.length) return [];
  const out: Violation[] = [];
  let offset = 0;
  for (const clause of sentence.split(ABSENCE_CLAUSE_RE)) {
    const start = sentence.indexOf(clause, offset);
    offset = start + clause.length;
    if (!clause || !ABSENCE_RE.test(clause) || ABSENCE_EXCUSE_RE.test(clause)) continue;
    const words = foldWords(clause);
    for (const c of qty) {
      const at = c.index ?? -1;
      if (at < start || at >= start + clause.length) continue;
      const q = toBaseQuantity(c.value as number, c.unit ?? "");
      if (!q || q.unit === "kos") continue;
      const owner = ledger.productIds().find((id) => {
        const p = getProduct(id);
        const pq = p?.quantity ? toBaseQuantity(p.quantity.amount, p.quantity.unit) : null;
        if (!p || !pq || pq.unit !== q.unit || Math.abs(pq.amount - q.amount) > 0.001) return false;
        const tokens = nameTokens(p.name);
        // Short name words inflect too ("sira" / "sir").
        const hit = tokens.filter((t) => words.some((w) => wordMatches(w, t) || (t.length === 3 && w.startsWith(t) && w.length <= 5))).length;
        return tokens.length > 0 && hit >= Math.min(2, tokens.length);
      });
      if (owner) out.push({ ...c, reason: `izdelek »${getProduct(owner)!.name}« (${c.raw}) je v rezultatih orodij – ne trdi, da ga ni` });
    }
  }
  return out;
}

/**
 * R7-5c: »Ni v katalogih.« / »Sladkarij ni v ponudbi.« while the tools found products of the category the user asked
 * for: a false denial. Repaired, or dropped for the composed answer of what was found. An expired-offer clause (»ni
 * več«, »ni veljavnega kataloga«, »v akciji«) is no denial of the category.
 */
function falseCategoryAbsence(sentence: string, ledger: TurnLedger): Violation[] {
  const hits = ledger.categoryHits;
  if (!hits) return [];
  for (const clause of sentence.split(ABSENCE_CLAUSE_RE)) {
    const m = clause ? ABSENCE_RE.exec(clause) : null;
    if (!m || ABSENCE_EXCUSE_RE.test(clause) || !deniesCategory(clause, hits.categories, hits.stems)) continue;
    const reason = `orodja so našla ${hits.count} izdelkov iz kategorije »${hits.categories.join(", ")}« – ne trdi, da jih ni; predstavi najdene`;
    return [{ kind: "absence", raw: m[0], value: m[0], index: sentence.indexOf(m[0]), reason }];
  }
  return [];
}

// ---------------------------------------------------------------- context dates

const VALIDITY_RE = /(?<![\p{L}\d])(velja\p{L}*|veljav\p{L}*|akcij\p{L}*|ponudb\p{L}*|popust\p{L}*|zni[zž]\p{L}*|poteč\p{L}*|potek\p{L}*|traja\p{L}*)(?![\p{L}\d])/iu;
const RANGE_BEFORE_RE = /(?<![\p{L}\d])(do|od|vključno\s+z|vkljucno\s+z)\s*$/iu;

/**
 * Does the sentence use this (context-only) date as an offer's validity date? True when the date follows "do" / "od"
 * or its clause (split on , ; : ( ) – —) carries a validity word, unless the clause is negated ("danes, 3. 12., ne velja
 * noben katalog").
 */
function validityClaim(sentence: string, c: Claim): boolean {
  const at = c.index ?? 0;
  const end = at + c.raw.length;
  const left = sentence.slice(0, at);
  const from = Math.max(...[",", ";", ":", "(", ")", "–", "—", " - "].map((d) => left.lastIndexOf(d) + d.length));
  const rightCut = sentence.slice(end).search(/[,;:()–—]| - /);
  const clause = sentence.slice(Math.max(0, from), rightCut < 0 ? sentence.length : end + rightCut);
  if (NEGATION_RE.test(clause)) return false;
  return RANGE_BEFORE_RE.test(left) || VALIDITY_RE.test(clause);
}

// ---------------------------------------------------------------- derived amounts

type MoneyCtx = {
  sentence: string;
  /** Money claims of the sentence (values ≥ 0). */
  amounts: number[];
  /** Explicit multipliers written in this sentence ("2 ×", "3 kose", "tri", a user count repeated here). */
  multipliers: number[];
  /** Counts the user typed this turn but this sentence does not repeat: multipliers only in a total's clause. */
  userMultipliers: number[];
  sumWord: boolean;
  diffWord: boolean;
  /** Pairs of money claims written as a comparison ("12,49 € proti 15,99 €", "(5,33 € / 5,55 €)"), by claim index. */
  paired: Set<number>;
  /** For each paired claim (by index), the other amount of its pair. */
  pairPartner: Map<number, Claim>;
  /**
   * Products the previous sentence names. One side of a comparison pair may name only one product:
   * "Paloma 4,69 €, Violeta 5,39 €. Na kos je Violeta cenejša, 0,27 € proti 0,47 €." 0,47 € is Paloma's.
   */
  previousNamed: string[];
  /** Offer prices of the products named in this sentence ("A in B skupaj staneta …" sums them). */
  named: number[];
};

const NUMBER_WORDS: Record<string, number> = { dva: 2, dve: 2, dvema: 2, tri: 3, trije: 3, štiri: 4, stiri: 4, pet: 5, šest: 6, sest: 6, sedem: 7, osem: 8, devet: 9, deset: 10, dvanajst: 12 };
const SUM_RE = /(?<![\p{L}\d])(skupaj|skupn\p{L}*|vsota|sešte\p{L}*|seste\p{L}*|znese\p{L}*|znaša|znasa|za\s+vse|celotn\p{L}*|košarica|kosarica)(?![\p{L}\d])|[=+]/iu;
const DIFF_RE = /(?<![\p{L}\d])(razlik\p{L}*|prihran\p{L}*|privarčuj\p{L}*|privarcuj\p{L}*|ceneje|dražje|drazje|cenej[sš]\p{L}*|dra[zž]j\p{L}*|manj)(?![\p{L}\d])|−/iu;
const PAIR_GAP_RE = /^\s*(?:\/\s*(?:kg|l|kos)\b\s*)?(?:proti|vs\.?|nasproti|v\s+primerjavi\s+z|namesto|oziroma|ali|in|\/|,)\s*(?:pri\s+\p{L}+\s+|za\s+\p{L}+\s+)?$/iu;

function moneyContext(sentence: string, claims: Claim[], ledger: TurnLedger, mentions: Mention[], previousNamed: string[] = []): MoneyCtx {
  const namedIds = new Set(mentions.map((m) => m.productId));
  const named = [...new Set(ledger.facts.filter((f) => f.kind === "price" && f.label === "price" && namedIds.has(f.productId)).map((f) => (f as { cents: number }).cents))];
  const money = claims.filter((c) => c.kind === "money" && (c.value as number) >= 0).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const multipliers = new Set<number>();
  for (const m of sentence.matchAll(/(?<![\d,.])(\d{1,2})\s*(?:[x×*]|krat\b)|[x×*]\s*(\d{1,2})(?![\d,.])|(?<![\d,.])(\d{1,2})\s+(?:kos\p{L}*|pakiranj\p{L}*|pakiranji|steklenic\p{L}*|vreč\p{L}*|vrec\p{L}*|zavoj\p{L}*|škatl\p{L}*|skatl\p{L}*|pločevin\p{L}*|lonč\p{L}*|kozarc\p{L}*)/giu)) {
    const n = Number(m[1] ?? m[2] ?? m[3]);
    if (n >= 2 && n <= 24) multipliers.add(n);
  }
  for (const w of sentence.toLowerCase().match(/\p{L}+/gu) ?? []) if (NUMBER_WORDS[w]) multipliers.add(NUMBER_WORDS[w]);
  // A count the user typed ("za 4 osebe") multiplies a price only where this sentence writes it again, or (below) in
  // a clause that states a total: "Sveže mleko stane 4,76 €" is never 4 × its price.
  const userMultipliers: number[] = [];
  for (const n of ledger.userIntegers()) {
    if (n < 2 || n > 24 || multipliers.has(n)) continue;
    if (new RegExp(`(?<![\\d,.])${n}(?![\\d]|[,.]\\d|\\.\\s*\\d)`).test(sentence)) multipliers.add(n);
    else userMultipliers.push(n);
  }
  const paired = new Set<number>();
  const pairPartner = new Map<number, Claim>();
  for (let i = 0; i + 1 < money.length; i++) {
    const a = money[i];
    const b = money[i + 1];
    const gap = sentence.slice((a.index ?? 0) + a.raw.length, b.index ?? 0);
    if (PAIR_GAP_RE.test(gap)) {
      paired.add(a.index ?? 0);
      paired.add(b.index ?? 0);
      pairPartner.set(a.index ?? 0, b);
      pairPartner.set(b.index ?? 0, a);
    }
  }
  return {
    sentence,
    amounts: money.map((c) => c.value as number),
    multipliers: [...multipliers],
    userMultipliers,
    sumWord: SUM_RE.test(sentence),
    diffWord: DIFF_RE.test(sentence),
    paired,
    pairPartner,
    previousNamed,
    named,
  };
}

const PER_UNIT_AFTER_RE = /^\s*(?:\/\s*|na\s+|za\s+)(?:1\s*)?(kg|kilogram\p{L}*|l|liter\p{L}*|100\s*g|100\s*ml|kos)(?![\p{L}\d])/iu;
/** The reference unit written right before the amount: "cena na liter pa 5,73 €", "na kg: 4,20 €". */
const PER_UNIT_BEFORE_RE =
  /(?<![\p{L}\d])(?:na|za)\s+(?:1\s*)?(kg|kilogram\p{L}*|l|liter\p{L}*|litr\p{L}*|100\s*g|100\s*ml|kos)\s*(?::\s*|(?:pa|je|znaša|znasa|bi\s+bila|bo)\s+)*(?:le\s+|samo\s+|približno\s+|okoli\s+)?$/iu;

/**
 * An amount the ledger does not hold but can reproduce: n × a price ("2 × 1,69 € = 3,38 €"), a unit price from a pack
 * price and the pack quantity, a saving (regular − price) or a sum / difference of amounts quoted in this answer.
 * Returns the products the amount belongs to ([] = a total of no single product), or null when it is not reproducible.
 */
function derivedOwners(c: Claim, sentence: string, ctx: MoneyCtx, ledger: TurnLedger, boundPrices: number[] = []): string[] | null {
  const cents = c.value as number;
  const owners = new Set<string>();
  const prices = ledger.facts.filter((f): f is Extract<typeof f, { kind: "price" }> => f.kind === "price");
  const totalClause = SUM_RE.test(clauseAround(sentence, c.index ?? 0, c.raw.length));
  const mults = totalClause ? [...ctx.multipliers, ...ctx.userMultipliers] : ctx.multipliers;
  for (const f of prices) if (f.label !== "unit" && mults.some((n) => n * f.cents === cents)) owners.add(f.productId);
  const after = sentence.slice((c.index ?? 0) + c.raw.length);
  const before = sentence.slice(0, c.index ?? 0);
  const rawUnit = (PER_UNIT_AFTER_RE.exec(after) ?? PER_UNIT_BEFORE_RE.exec(before))?.[1]?.toLowerCase();
  // "liter" / "litra" / "kilogram" → the reference unit's short form.
  const unit = rawUnit && (/^lit/.test(rawUnit) ? "l" : /^kilo/.test(rawUnit) ? "kg" : rawUnit);
  if (unit) {
    for (const f of prices) {
      if (f.label === "unit") continue;
      const q = getProduct(f.productId)?.quantity;
      const base = q ? baseAmount(q.amount, q.unit) : null;
      if (!base) continue;
      const per = /^100/.test(unit) ? 100 : unit === "kos" ? 1 : 1000;
      if (unit === "kos" ? base.unit !== "kos" : base.unit === "kos") continue;
      if (Math.abs((f.cents * per) / base.amount - cents) <= 1) owners.add(f.productId);
    }
  }
  if (ctx.diffWord) {
    for (const f of prices) {
      if (f.label !== "price") continue;
      const reg = prices.find((g) => g.label === "regular" && g.offerId === f.offerId);
      if (reg && reg.cents - f.cents === cents) owners.add(f.productId);
    }
  }
  if (owners.size) return [...owners];
  // Sums and differences of operands only: offer prices of the products this sentence names, offer prices / totals /
  // line amounts in this sentence, and operands released earlier in this answer. Never a regular or unit price.
  const allMults = [...ctx.multipliers, ...ctx.userMultipliers];
  const pool = [...new Set([...ctx.named, ...ctx.amounts.filter((a) => a !== cents && (ledger.isOperand(a) || multipleOf(a, allMults, prices))), ...ledger.quotedAmounts()])].slice(0, 14);
  // An amount bound to a product ("Sveže mleko stane manj, 0,20 €") must be built from that product's own price.
  const need = boundPrices.length ? (a: number) => boundPrices.some((p) => a === p || (p > 0 && a % p === 0 && a / p <= 24)) : null;
  if (ctx.diffWord) for (const a of pool) for (const b of pool) if (a - b === cents && (!need || need(a) || need(b))) return [];
  if (ctx.sumWord && subsetSum(pool, cents, need)) return [];
  // Over / under the budget the user stated: verified total − budget ("6,57 € … to je 1,57 € nad vašimi 5 €") or
  // budget − total ("ostane 0,43 €"). Never for an amount the sentence binds to a product as its price.
  if (!need && BUDGET_GAP_RE.test(sentence)) {
    const budgets = ledger.facts.filter((f) => f.kind === "total" && f.label === "budget").map((f) => (f as { cents: number }).cents);
    const totals = [...pool, ...ledger.facts.filter((f) => f.kind === "total" && f.label !== "budget").map((f) => (f as { cents: number }).cents)];
    if (budgets.some((b) => totals.some((t) => t !== b && Math.abs(t - b) === cents))) return [];
  }
  return null;
}

/** Wording of an amount over / under a budget: "nad", "čez", "presega", "manjka", "ostane", "več kot". */
export const BUDGET_GAP_RE = /(?<![\p{L}\d])(nad|čez|cez|preko|prese\p{L}*|prekora\p{L}*|več|vec|preveč|prevec|manjka\p{L}*|zmanjka\p{L}*|premalo|ostane\p{L}*|ostan\p{L}*|ostal\p{L}*|dodatn\p{L}*|doplač\p{L}*|doplac\p{L}*|razlik\p{L}*)(?![\p{L}\d])/iu;

function multipleOf(a: number, mults: number[], prices: { cents: number; label: string }[]): boolean {
  return prices.some((f) => f.label === "price" && mults.some((n) => n * f.cents === a));
}

/** The clause around a claim: the sentence cut at ";" and at commas that are not a decimal comma. */
function clauseAround(sentence: string, index: number, len: number): string {
  let start = 0;
  let end = sentence.length;
  for (const m of sentence.matchAll(/;|(?<!\d),|,(?!\d)|\s[–—-]\s/g)) {
    const i = m.index ?? 0;
    if (i + m[0].length <= index) start = i + m[0].length;
    else if (i >= index + len) {
      end = i;
      break;
    }
  }
  return sentence.slice(start, end);
}

function baseAmount(amount: number, unit: string): { amount: number; unit: "g" | "ml" | "kos" } | null {
  const u = unit.toLowerCase();
  if (u === "g") return { amount, unit: "g" };
  if (u === "kg") return { amount: amount * 1000, unit: "g" };
  if (u === "ml") return { amount, unit: "ml" };
  if (u === "l") return { amount: amount * 1000, unit: "ml" };
  if (u === "dl") return { amount: amount * 100, unit: "ml" };
  if (u === "cl") return { amount: amount * 10, unit: "ml" };
  if (/^kos/.test(u)) return { amount, unit: "kos" };
  return null;
}

/** Is `target` the sum of two or more of `pool` (each used at most once), with at least one operand passing `need`? */
function subsetSum(pool: number[], target: number, need: ((a: number) => boolean) | null = null): boolean {
  const n = pool.length;
  for (let mask = 1; mask < 1 << n; mask++) {
    if ((mask & (mask - 1)) === 0) continue; // a single amount is not a sum
    let s = 0;
    let ok = !need;
    for (let i = 0; i < n; i++) {
      if (!(mask & (1 << i))) continue;
      s += pool[i];
      if (need && need(pool[i])) ok = true;
    }
    if (s === target && ok) return true;
  }
  return false;
}

// ---------------------------------------------------------------- archive mode

/**
 * Words that place a claim in the present ("trenutno", "ta teden", "danes", "zdaj", "aktualno", "še vedno", "še traja",
 * "velja (še) do nedelje", "do konca tedna"). Only present-tense "velja"/"veljajo": "je veljala do nedelje" is past.
 */
const CURRENT_RE = /(?<![\p{L}\d])(trenutn\p{L}*|ta\s+teden|ta\s+vikend|ta\s+mesec|v\s+tem\s+tednu|v\s+tem\s+mesecu|danes|dana[sš]nj\p{L}*|zdaj|sedaj|aktualn\p{L}*|ta\s+hip|[sš]e\s+vedno|[sš]e\s+traj\p{L}*|velja(?:jo)?\s+(?:[sš]e\s+)?do\s+(?:nedelj\p{L}*|sobot\p{L}*|petk\p{L}*|ponedeljk\p{L}*|torka|srede|četrtka|cetrtka|konca\s+(?:tedna|meseca|vikenda))|do\s+konca\s+(?:tedna|vikenda))(?![\p{L}\d])/iu;
/** Present tense "is on sale" ("je v akciji", "so v akciji"); "je bil v akciji" does not match (the words must be adjacent). */
const ON_SALE_NOW_RE = /(?<![\p{L}\d])(je|so|sta)\s+v\s+akciji(?![\p{L}\d])/iu;
/** A clause that speaks about the archive / a named catalog states what that catalog had ("v arhivskem katalogu je … v akciji"). */
const CATALOG_FRAME_RE = /(?<![\p{L}\d])(arhiv\p{L}*|katalog\p{L}*|letak\p{L}*)(?![\p{L}\d])/iu;
/** The claim explicitly names the archive or the last / previous catalog: then even "ta teden" / "trenutno" is honest. */
const ARCHIVE_FRAME_RE = /(?<![\p{L}\d])(arhiv\p{L}*|zadnj\p{L}*\s+(?:arhivsk\p{L}*\s+)?katalog\p{L}*|prej[sš]nj\p{L}*\s+katalog\p{L}*|pretekl\p{L}*\s+katalog\p{L}*|potekl\p{L}*\s+katalog\p{L}*)(?![\p{L}\d])/iu;
/** Words that say an offer still holds: never honest about an archive, whatever catalog the claim names (review F1). */
const PERSIST_RE = /(?<![\p{L}\d])([sš]e\s+vedno|[sš]e\s+traj\p{L}*|[sš]e\s+velja\p{L}*|velja(?:jo)?\s+(?:[sš]e\s+)?do|do\s+konca\s+(?:tedna|vikenda|meseca))(?![\p{L}\d])/iu;
/** A concrete offer in the claim (an amount, a percentage, "v akciji", "stane", "po 1,99"): then the frame is no excuse. */
const CONCRETE_OFFER_RE = /€|\d+[,.]\d{1,2}|\d\s*%|(?<![\p{L}\d])(v\s+akciji|eur\p{L}*|evr\p{L}*|stane\p{L}*|po\s+\d|za\s+\d|cen[aeiou]?|zni[zž]an\p{L}*|popust\p{L}*)(?![\p{L}\d])/iu;
/** Past tense in the claim's clauses: the sentence reports what was ("je stalo", "je bil v akciji", "je veljala"). */
const PAST_RE = /(?<![\p{L}\d])(bil[aoie]?|stal[aoi]?|veljal[aoi]?|trajal[aoi]?|potekl\p{L}*)(?![\p{L}\d])/iu;
/** Clause boundaries: punctuation and the conjunctions that start a new statement. */
const CLAUSE_SPLIT_RE = /[,;:()–—]|\s-\s|(?<![\p{L}\d])(?=(?:ker|ampak|toda|vendar|zato|a|in|pa|kjer|ko|če|ce)\s)/iu;
/** Words that make it an offer / price claim. */
const OFFER_RE = /(?<![\p{L}\d])(akcij\p{L}*|ponudb\p{L}*|ponuja\p{L}*|popust\p{L}*|zni[zž]an\p{L}*|prodaj\p{L}*|stane|stanej\p{L}*|stal\p{L}*|cen[aeiou]?|cenej\p{L}*|velja\p{L}*|na\s+voljo|kupi\p{L}*|dobi[sš]\p{L}*|poceni)(?![\p{L}\d])|€|%/iu;
/** A present-tense word naming the catalog itself ("iz trenutnih katalogov", "aktualni letak"). */
const CURRENT_CATALOG_RE = /(?<![\p{L}\d])(trenutn\p{L}*|aktualn\p{L}*|dana[sš]nj\p{L}*)\s+(katalog\p{L}*|letak\p{L}*)(?![\p{L}\d])/iu;
/** A negation makes it the honest archive statement ("trenutno ni veljavnega kataloga", "cene niso več aktualne"). */
const NEGATION_RE = /(?<![\p{L}\d])(ni|niso|nima|nimajo|ne\s+velja\p{L}*|nobe\p{L}*|ne\s+obstaja\p{L}*)(?![\p{L}\d])/iu;

/**
 * Archive mode: every price comes from an expired catalog, so a sentence that presents an offer / price as current
 * ("trenutno je v akciji", "ta teden stane 1,99 €", "danes dobiš …") is false. Returns the offending word, else null.
 * A negation passes only inside the claim itself: the clause with the present-tense word up to the next clause that
 * names the offer / price ("Trenutno ne velja noben katalog, ponudbe so potekle." passes; "Trenutno je X v akciji za
 * 3,99 €, ni treba čakati." does not: its "ni" belongs to another clause).
 */
export function archiveCurrentness(sentence: string): string | null {
  const clauses = sentence.split(new RegExp(CLAUSE_SPLIT_RE.source, "giu")).filter((c) => c && c.trim());
  for (let i = 0; i < clauses.length; i++) {
    const strong = CURRENT_RE.exec(clauses[i]);
    const weak = strong ? null : ON_SALE_NOW_RE.exec(clauses[i]);
    const hit = strong ?? weak;
    if (!hit) continue;
    // The claim's span: this clause, else forward to the first clause that names the offer, else back to one before it.
    // "iz trenutnih katalogov" / "aktualni katalog" is itself the claim: it calls the archive current, with or without a price.
    let span: string[] | null = CURRENT_CATALOG_RE.test(clauses[i]) ? [clauses[i]] : null;
    for (let j = i; j < clauses.length && !span; j++) if (OFFER_RE.test(clauses[j])) span = clauses.slice(i, j + 1);
    for (let j = i - 1; j >= 0 && !span; j--) if (OFFER_RE.test(clauses[j])) span = clauses.slice(j, i + 1);
    if (!span) continue;
    const text = span.join(" ");
    if (NEGATION_RE.test(text) || PAST_RE.test(text)) continue;
    if (weak && CATALOG_FRAME_RE.test(text)) continue;
    // "Ta teden imam le arhivske akcije iz zadnjega kataloga:" answers the user's "this week" honestly. A bare
    // "katalog" is not enough ("V katalogu je ta teden X po 1,99 €." still presents the offer as current). The frame
    // excuses only an opener with no concrete offer in it: "Arhivska akcija še vedno velja: 1,99 €" and "Mleko iz
    // zadnjega kataloga je trenutno v akciji za 1,99 €" call an expired price current (review F1).
    if (strong && ARCHIVE_FRAME_RE.test(text) && !PERSIST_RE.test(text) && !CONCRETE_OFFER_RE.test(text)) continue;
    return hit[0];
  }
  return null;
}

// ---------------------------------------------------------------- price ranges (R7-5a)

/** An amount inside a range: "0,55 €", "€ 0,55", "0,55 EUR", "0,59" (the currency may sit on the other end only). */
const RANGE_AMT = String.raw`(?:€\s*)?\d{1,4}(?:,\d{2})?(?:\s*(?:€|eur(?:o|a|i|ov)?(?![\p{L}])|evr\p{L}*))?`;
/** »med X in Y«, »od X do Y«, »X–Y«. */
const RANGE_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:med|od)\s+(${RANGE_AMT})\s+(?:in|do)\s+(${RANGE_AMT})|(?<![\p{L}\d,.])(${RANGE_AMT})\s*[–—-]\s*(${RANGE_AMT})`,
  "giu",
);
/** A range of savings / totals, not of prices. */
const RANGE_NOT_PRICES_RE = /(?<![\p{L}\d])(razlik\p{L}*|prihran\p{L}*|privar[čc]\p{L}*|popust\p{L}*|skupaj|skupn\p{L}*|vsota|proračun\p{L}*|proracun\p{L}*|budžet\p{L}*|budzet\p{L}*)(?![\p{L}\d])/iu;
/** Regular prices: »redne cene so med …«, »(sicer 0,69–0,79 €)«. */
const RANGE_REGULAR_RE = /(?<![\p{L}\d])(redn\p{L}*|sicer|brez\s+kartice|PC)(?![\p{L}\d])/u;
/** »Ostale / preostale / druge …«: the products not named before. */
const RANGE_REST_RE = /(?<![\p{L}\d])(ostal\p{L}*|preostal\p{L}*|drug\p{L}*)(?![\p{L}\d])/iu;
const RANGE_CLAUSE_START_RE = /[,;:(\n•]/g;
const BANNER_WORDS = new Set(["spar", "despar", "interspar", "eurospar", "mega"]);

type RangeHit = { aStart: number; aEnd: number; bStart: number; bEnd: number; a: number; b: number; fix: [number, number] | null; ok: boolean };

const rangeAmount = (raw: string): { cents: number; money: boolean; currency: boolean } | null => {
  const m = /(\d{1,4})(?:,(\d{2}))?/.exec(raw);
  if (!m) return null;
  const currency = /€|eur|evr/i.test(raw);
  return { cents: Number(m[1]) * 100 + Number(m[2] ?? 0), money: currency || m[2] !== undefined, currency };
};

/**
 * The products a range speaks of, in the clause that holds it: the products it names, else the products of a brand it
 * names (»poslastice Molly«), narrowed by a name word that only some of them have (»poslastice«).
 */
function rangeSet(clause: string, ledger: TurnLedger): string[] {
  const priced = ledger.pricedProductIds();
  const named = [...mentionPositions(clause, ledger, priced).keys()];
  if (named.length >= 2) return named;
  const brandOf = (id: string) => foldWords(getProduct(id)?.brand ?? "").join("");
  const words = [...clause.matchAll(/[\p{L}]+/gu)].map((m) => ({ raw: m[0], w: foldWords(m[0]).join("") }));
  const brandWords = new Set(
    words
      .filter((x) => x.w.length >= 4 && /^\p{Lu}/u.test(x.raw) && !BANNER_WORDS.has(x.w))
      .filter((x) => priced.some((id) => brandOf(id) && wordMatches(x.w, brandOf(id))))
      .map((x) => x.w),
  );
  if (!brandWords.size) return named;
  let set = priced.filter((id) => [...brandWords].some((w) => wordMatches(w, brandOf(id))));
  for (const x of words) {
    if (x.w.length < 4 || brandWords.has(x.w)) continue;
    const some = set.filter((id) => nameTokens(getProduct(id)?.name ?? "").some((t) => wordMatches(x.w, t)));
    if (some.length && some.length < set.length) set = some;
  }
  return set;
}

/** Every price range of the sentence, whether it is the named products' lowest–highest price, and the true one. */
function priceRanges(sentence: string, ledger: TurnLedger, previous?: string): RangeHit[] {
  const out: RangeHit[] = [];
  RANGE_RE.lastIndex = 0;
  for (const m of sentence.matchAll(RANGE_RE)) {
    const at = m.index ?? 0;
    const aRaw = m[1] ?? m[3];
    const bRaw = m[2] ?? m[4];
    const A = rangeAmount(aRaw);
    const B = rangeAmount(bRaw);
    if (!A || !B || !A.money || !B.money || !(A.currency || B.currency)) continue;
    const aStart = at + m[0].indexOf(aRaw);
    const bStart = at + m[0].lastIndexOf(bRaw);
    const aEnd = aStart + aRaw.length;
    const bEnd = bStart + bRaw.length;
    // Unit prices (»0,55–1,19 €/kg«) and per-unit amounts are not shelf prices.
    if (PER_UNIT_AFTER_RE.test(sentence.slice(bEnd)) || PER_UNIT_AFTER_RE.test(sentence.slice(aEnd))) continue;
    const starts = [0, ...[...sentence.slice(0, at).matchAll(RANGE_CLAUSE_START_RE)].map((s) => (s.index ?? 0) + 1)];
    let from = starts[starts.length - 1];
    let clause = sentence.slice(from, bEnd);
    if (RANGE_NOT_PRICES_RE.test(clause)) continue;
    if ([A.cents, B.cents].some((c) => ledger.isTotal(c) && !ledger.hasMoney(c))) continue;
    let set = rangeSet(clause, ledger);
    // »Poslastice Molly: 0,59–1,19 €«: the colon introduces the range; its subject is before it.
    if (set.length < 2 && starts.length > 1 && sentence[from - 1] === ":") {
      const wider = sentence.slice(starts[starts.length - 2], bEnd);
      const widerSet = rangeSet(wider, ledger);
      if (widerSet.length >= 2 && !RANGE_NOT_PRICES_RE.test(wider)) {
        from = starts[starts.length - 2];
        clause = wider;
        set = widerSet;
      }
    }
    if (set.length < 2) continue;
    const span = (ids: string[], label: "price" | "regular"): [number, number] | null => {
      const cents = ledger.facts.filter((f) => f.kind === "price" && f.label === label && ids.includes(f.productId)).map((f) => (f as { cents: number }).cents);
      return cents.length ? [Math.min(...cents), Math.max(...cents)] : null;
    };
    const sets = [set];
    if (previous && RANGE_REST_RE.test(clause)) {
      const before = new Set(mentionPositions(previous, ledger, ledger.pricedProductIds()).keys());
      const rest = set.filter((id) => !before.has(id));
      if (rest.length && rest.length < set.length) sets.unshift(rest);
    }
    const regular = RANGE_REGULAR_RE.test(sentence.slice(Math.max(0, from - 1), bEnd));
    const candidates: [number, number][] = [];
    for (const ids of sets) for (const label of regular ? (["regular", "price"] as const) : (["price", "regular"] as const)) {
      const s = span(ids, label);
      if (s) candidates.push(s);
    }
    if (!candidates.length) continue;
    const ok = candidates.some(([lo, hi]) => lo === A.cents && hi === B.cents);
    const fix = candidates[0][0] < candidates[0][1] ? candidates[0] : null;
    out.push({ aStart, aEnd, bStart, bEnd, a: A.cents, b: B.cents, fix, ok });
  }
  return out;
}

const formatCents = (c: number) => `${Math.floor(c / 100)},${String(c % 100).padStart(2, "0")}`;

/**
 * R7-5a: a range claim »med X in Y« / »od X do Y« / »X–Y« over named products says X is their lowest price and Y their
 * highest. A wrong end is replaced by the verified one; a range that cannot be repaired is left for the validator.
 */
export function repairRanges(sentence: string, ledger: TurnLedger, previous?: string): string {
  if (!/\d/.test(sentence) || !/[-–—]|med|od/i.test(sentence)) return sentence;
  const hits = priceRanges(sentence, ledger, previous).filter((h) => !h.ok && h.fix);
  let out = sentence;
  for (const h of hits.reverse()) {
    const sub = (s: number, e: number, cents: number) => {
      const raw = out.slice(s, e);
      out = out.slice(0, s) + raw.replace(/\d{1,4}(?:,\d{2})?/, formatCents(cents)) + out.slice(e);
    };
    sub(h.bStart, h.bEnd, h.fix![1]);
    sub(h.aStart, h.aEnd, h.fix![0]);
  }
  return out;
}

function rangeViolations(sentence: string, ledger: TurnLedger, previous?: string): Violation[] {
  return priceRanges(sentence, ledger, previous)
    .filter((h) => !h.ok)
    .map((h) => ({ kind: "money" as const, raw: sentence.slice(h.aStart, h.bEnd).trim(), value: h.a, index: h.aStart, reason: "razpon cen ne ustreza izdelkom" }));
}

// ---------------------------------------------------------------- price ↔ product binding

/** The SPAR loyalty card (»kartica SPAR plus«, »s kartico SPAR Plus«, »SPAR plus«): a price condition, not a brand. */
const LOYALTY_CARD_RE = /(?<![\p{L}\d])(?:(?:s\s+)?kartic\p{L}*\s+)?SPAR\s*plus(?![\p{L}\d])/giu;

/** A product named in the sentence: where its name starts and ends (character indexes), how many name words matched. */
type Mention = { productId: string; index: number; end: number; hits: number };

/** Folded name word → the brands (folded; the product id when it has none) of the catalog products whose names have it. */
let nameWordBrands: Map<string, Set<string>> | null = null;
/**
 * How many brands' product names in the catalog have exactly this (folded) word. Exact, not by stem: »whiskas« shares
 * a stem with »whisky«, but only Whiskas products are named »Whiskas«.
 */
function catalogBrandsOfWord(word: string): number {
  if (!nameWordBrands) {
    nameWordBrands = new Map();
    for (const p of catalogProducts) {
      const brand = foldWords(p.brand ?? "").join("") || p.id;
      for (const t of nameTokens(p.name)) nameWordBrands.set(t, (nameWordBrands.get(t) ?? new Set()).add(brand));
    }
  }
  return nameWordBrands.get(word)?.size ?? 0;
}

/**
 * Products of this turn's ledger (with price facts) named in the sentence: ≥ min(2, name tokens) significant name
 * words within a short window. Same matching as the auto product cards (blocks.ts).
 */
function productMentions(text: string, ledger: TurnLedger, ids?: readonly string[]): Mention[] {
  // R4-1: the loyalty card (»s kartico SPAR plus«) is not the SPAR brand — it names no product.
  const sentence = text.replace(LOYALTY_CARD_RE, (m) => " ".repeat(m.length));
  const words = [...sentence.matchAll(/[\p{L}\d]+/gu)].map((m) => ({ w: foldWords(m[0]).join(""), index: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  if (!words.length) return [];
  const out: Mention[] = [];
  const priced = ids ? [...ids] : ledger.pricedProductIds();
  const tokensOf = new Map(priced.map((id) => [id, nameTokens(getProduct(id)?.name ?? "")]));
  // A brand-like word: capitalised in the text, ≥ 4 letters, in the name of exactly one priced product ("Perwoll").
  // R4-4: when that word is also the brand of other priced products ("Scotty" is in the name of "Briketi za pse Scotty"
  // only, but "Mokra hrana za pse multipack" is a Scotty product too), it names all of them (ambiguous: all count).
  const brandMemo = new Map<number, string[]>();
  const brandOf = (word: { w: string; index: number }): string[] => {
    if (!brandMemo.has(word.index)) brandMemo.set(word.index, brandOwners(word));
    return brandMemo.get(word.index)!;
  };
  const brandOwners = (word: { w: string; index: number }): string[] => {
    if (word.w.length < 4 || !/\p{Lu}/u.test(sentence[word.index] ?? "")) return [];
    // R4-4: a word the catalog's names use for several brands is a descriptor, not a brand: "Heineken Svetlo" is not
    // "Svetlo pivo Tuborg" (»svetlo« is also in "Pivo Laško Zlatorog svetlo").
    if (catalogBrandsOfWord(word.w) > 1) return [];
    // R7-4: a word of another priced product's brand names that brand, not a name it merely shares a stem with:
    // »Vinska« in "Cviček PTP, Vinska klet Colnar" is not "Vino Refošk" (»vin-«). A brand word that is itself a priced
    // product's name word ("Scotty" in "Briketi za pse Scotty") stays a brand-like word (R4-4).
    if (
      priced.some((id) => foldWords(getProduct(id)?.brand ?? "").includes(word.w) && !(tokensOf.get(id) ?? []).includes(word.w)) &&
      !priced.some((id) => (tokensOf.get(id) ?? []).includes(word.w))
    )
      return [];
    const owners = priced.filter((id) => (tokensOf.get(id) ?? []).some((t) => wordMatches(word.w, t)));
    const brandOfId = (id: string) => foldWords(getProduct(id)?.brand ?? "").join("");
    if (owners.length !== 1) {
      // R4-4: several named products of the one brand the word is ("Heineken" in "Pivo Heineken" and "Brezalkoholno
      // pivo Heineken 0,0"): the brand alone names all of them, as with one owner.
      const brands = new Set(owners.map(brandOfId));
      const shared = brands.size === 1 ? [...brands][0] : "";
      if (owners.length < 2 || !shared || !wordMatches(word.w, shared)) return [];
      return priced.filter((id) => brandOfId(id) === shared);
    }
    const brand = brandOfId(owners[0]);
    if (!brand || !wordMatches(word.w, brand)) return owners;
    return priced.filter((id) => id === owners[0] || brandOfId(id) === brand);
  };
  // R7-4: one-word aliases that are also name words ("cviček", "refošk"); a shared category alias ("vino") names no one.
  const oneWordAliases = new Map(priced.map((id) => [id, (getProduct(id)?.aliases ?? []).map((a) => foldWords(a)).filter((a) => a.length === 1).map((a) => a[0])]));
  // Only to tell compared products apart (≥ 2 priced), and only as an inflection of the alias itself ("cvička", not the
  // looser stem of »mlečnih« for "mleko"): a lone product's one word stays unnamed as before ("Za 15 € lahko kupiš sopek").
  const aliasForm = (w: string, a: string) => a.length >= 4 && w.startsWith(a.slice(0, Math.max(4, a.length - 2))) && w.length <= a.length + 3;
  const ownWord = (w: string, productId: string): boolean =>
    priced.length >= 2 &&
    (oneWordAliases.get(productId) ?? []).some((a) => (tokensOf.get(productId) ?? []).includes(a) && aliasForm(w, a)) &&
    !priced.some((id) => id !== productId && [...(tokensOf.get(id) ?? []), ...(oneWordAliases.get(id) ?? [])].some((t) => wordMatches(w, t)));
  for (const productId of priced) {
    const tokens = tokensOf.get(productId) ?? [];
    if (!tokens.length) continue;
    const need = Math.min(2, tokens.length);
    for (let i = 0; i < words.length; i++) {
      if (!tokens.some((t) => wordMatches(words[i].w, t))) {
        // The brand, not in this product's name, shared with the one product whose name has it. Right after this
        // product's own name ("Mokra hrana Scotty") it is part of that name; alone it names every product of the brand.
        if (brandOf(words[i]).includes(productId)) {
          const own = out.find((m) => m.productId === productId && m.end <= words[i].index && /^[\s*_]*(?:[\p{L}]+[\s*_]+){0,2}$/u.test(sentence.slice(m.end, words[i].index)));
          if (own) {
            own.end = words[i].end;
            own.hits += 1;
          } else out.push({ productId, index: words[i].index, end: words[i].end, hits: 1 });
        }
        continue;
      }
      const hit = new Set<string>();
      let end = words[i].end;
      for (let j = i; j < Math.min(words.length, i + 7); j++) {
        // R4-4: a name does not run across a price: in "Bio kokosovo olje (10,73 €/l), Ekstra deviško oljčno olje …" the
        // words »olje … Ekstra deviško oljčno« are not one name.
        if (j > i && sentence.slice(words[j - 1].end, words[j].index).includes("€")) break;
        for (const t of tokens) {
          if (!wordMatches(words[j].w, t)) continue;
          hit.add(t);
          end = words[j].end;
        }
      }
      if (hit.size >= need) {
        out.push({ productId, index: words[i].index, end, hits: hit.size });
        // Skip past this mention so one name is one mention.
        while (i + 1 < words.length && tokens.some((t) => wordMatches(words[i + 1].w, t))) i++;
      } else if (brandOf(words[i]).includes(productId) || ownWord(words[i].w, productId)) {
        // A brand alone ("Perwoll stane 15,99 €") names its product with one word; so does a name word the catalog
        // lists as the product's own one-word name, used by no other priced product ("cviček" for "Cviček PTP").
        out.push({ productId, index: words[i].index, end: words[i].end, hits: 1 });
      }
    }
  }
  return out;
}

/**
 * Where each of the given products is first named in the text (same matching as the price checks); unnamed ones are
 * absent. Overlapping names resolve to the one matched by the most words.
 */
export function mentionPositions(text: string, ledger: TurnLedger, ids: readonly string[]): Map<string, number> {
  const mentions = productMentions(text, ledger, ids);
  const out = new Map<string, number>();
  for (const m of mentions) {
    const better = mentions.some((o) => o !== m && o.index < m.end && o.end > m.index && o.hits > m.hits);
    if (better) continue;
    if (!out.has(m.productId) || m.index < out.get(m.productId)!) out.set(m.productId, m.index);
  }
  return out;
}

/**
 * The products a money claim speaks about: the nearest product name before it (a list line "Mleko …: 1,19 €", "X stane
 * 1,19 €, Y pa 0,99 €"), else the nearest one after it ("Za 1,19 € dobiš mleko …"). Several products named at the same
 * place (ambiguous names) all count.
 *
 * Names that share words overlap: in "Prekmurska domača skuta" the words "domača skuta" also name "Domači skutni
 * štruklji", and in "Sadni jogurt Mu tekoči" the words "jogurt Mu" also name "Navadni jogurt Mu". Of the mentions that
 * overlap the nearest one, the name matched by the most words is the product meant (ties all count).
 */
function boundProducts(c: Claim, mentions: Mention[], sentence?: string): string[] {
  const at = c.index ?? 0;
  if (sentence !== undefined) {
    // R4-4: the owner named right after the amount, in an apposition or with »pri«, is the one the amount is said of:
    // "stane 0,99 € (Pomursko mleko, prej 1,65 €)", "0,99 € pri Pomurskih mlekarnah (trajno) ali 1,19 € pri …".
    const post = postAttribution(at + c.raw.length, mentions, sentence);
    if (post.length) return post;
    // Such a name belongs to the amount before it, not to an amount after its apposition / list item has ended
    // ("… pri Pomurskih mlekarnah (trajno) ali 1,19 € pri SPAR"); inside it ("(Pomursko mleko, prej 1,65 €)") it binds.
    mentions = mentions.filter((m) => {
      const lead = POST_ATTRIBUTION_LEAD_RE.exec(sentence.slice(0, m.index));
      if (!lead || m.index > at) return true;
      const between = sentence.slice(m.end, at);
      return !(lead[1] === "(" ? /\)/.test(between) : POST_ATTRIBUTION_SEP_RE.test(between));
    });
  }
  const before = mentions.filter((m) => m.index < at);
  const pick = before.length ? Math.max(...before.map((m) => m.index)) : Math.min(...mentions.filter((m) => m.index > at).map((m) => m.index));
  if (!Number.isFinite(pick)) return [];
  const nearest = mentions.filter((m) => m.index === pick);
  const from = Math.min(...nearest.map((m) => m.index));
  const to = Math.max(...nearest.map((m) => m.end));
  // Only names that start before the claim can overlap a name before it (a list line binds to its own name).
  const cluster = mentions.filter((m) => m.index < to && m.end > from && (pick < at ? m.index < at : true));
  const best = Math.max(...cluster.map((m) => m.hits));
  const winners = [...new Set(cluster.filter((m) => m.hits === best).map((m) => m.productId))];
  // R4-4: a name that wins only by words the catalog lists as a variant of another named product also names that one:
  // "Kava v zrnu Segafredo (Selezione Crema ali Espresso)" is "Kava v zrnu Segafredo Selezione Crema" (Despar) by the
  // most words, but »Selezione Crema« is a listed variant of "Kava v zrnu Segafredo" (SPAR), so both count.
  // The winner's name may run on before the cluster ("Kava v zrnu Segafredo (Selezione Crema …"): its whole span counts.
  const span = mentions.filter((m) => winners.includes(m.productId) && m.index < to && m.end > from);
  const lo = Math.min(...span.map((m) => m.index));
  const hi = Math.max(...span.map((m) => m.end));
  const variants = mentions.filter((m) => m.index < hi && m.end > lo && (pick < at ? m.index < at : true) && !winners.includes(m.productId) && winners.some((w) => coveredByVariant(w, m.productId)));
  return [...new Set([...winners, ...variants.map((m) => m.productId)])];
}

/** Every name word of `winner` that `other`'s name lacks is a word of `other`'s catalog aliases (a variant it covers). */
function coveredByVariant(winner: string, other: string): boolean {
  const own = nameTokens(getProduct(other)?.name ?? "");
  const extra = nameTokens(getProduct(winner)?.name ?? "").filter((t) => !own.includes(t));
  if (!extra.length) return false;
  const aliasWords = new Set((getProduct(other)?.aliases ?? []).flatMap((a) => nameTokens(a)));
  return extra.every((t) => aliasWords.has(t));
}

/** An amount, then »(« or »pri«, right before a product name: the name says whose amount it is. */
const POST_ATTRIBUTION_LEAD_RE = /\d\s*(?:€|eur\p{L}*)[\s*_]*(\(|pri\s)[\s*_]*$/iu;
/** The end of a »pri Name« list item: »,« »;« »)« or »ali« / »in« / »oziroma« / »ter«. */
const POST_ATTRIBUTION_SEP_RE = /[,;)]|(?<![\p{L}\d])(?:ali|in|ter|oziroma)(?![\p{L}\d])/iu;
/**
 * What may follow such a name: at most three more name-like words (»SPAR«, »3,5 %«, »1 l«), then the apposition / list
 * item ends (»,« »)« »;« ».« »(«, »ali«, »in«, end). No verb: "0,99 € (Pomursko mleko je dražje)" is not an apposition.
 */
const POST_ATTRIBUTION_END_RE = /^(?:[\s*_%]*(?!(?:je|so|sta|ni|niso|bo|bi|ima|imajo|stane|stanejo|velja|veljajo)(?![\p{L}\d]))[\p{L}\d]+(?:,\d+)?){0,3}[\s*_%]*(?:[,);.(]|$|(?:ali|in|ter|oziroma)(?![\p{L}\d]))/iu;

/**
 * The product(s) named right after an amount ending at `end`, as »(Name, …)« or »pri Name«, where the name ends the
 * apposition (not "0,99 € (Pomursko mleko je dražje)"). Overlapping names resolve to the most words matched.
 */
function postAttribution(end: number, mentions: Mention[], sentence: string): string[] {
  const lead = /^[\s*_]*(?:\(|pri\s)[\s*_]*/iu.exec(sentence.slice(end));
  if (!lead) return [];
  const at = end + lead[0].length;
  const here = mentions.filter((m) => m.index === at);
  if (!here.length) return [];
  const best = Math.max(...here.map((m) => m.hits));
  const top = here.filter((m) => m.hits === best);
  if (!top.every((m) => POST_ATTRIBUTION_END_RE.test(sentence.slice(m.end)))) return [];
  return [...new Set(top.map((m) => m.productId))];
}

/** Wording that makes an amount a total / budget rather than one product's price. */
const TOTAL_WORD_RE = /(?<![\p{L}\d])(skupaj|skupn\p{L}*|vsota|proračun\p{L}*|proracun\p{L}*|budžet\p{L}*|budzet\p{L}*|ostane\p{L}*|ostal\p{L}*|ostanek\p{L}*|na\s+voljo\s+ima\p{L}*|ima\p{L}*\s+na\s+voljo|za\s+vse|celotn\p{L}*|znese\p{L}*|znaša|znasa)(?![\p{L}\d])/iu;

/** Wording that states an amount as what something costs. */
const PRICE_VERB_RE = /(?<![\p{L}\d])(stane|stanejo|stal\p{L}*|cena\s+(?:je|znaša|znasa)|po\s+ceni|za\s+ceno)(?![\p{L}\d])/iu;
/** The amount is a limit ("do 20 €", "pod 20 €", "največ 20 €", "manj kot 20 €", "za 20 €"), not a price. */
const BUDGET_LEAD_RE = /(?<![\p{L}\d])(do|pod|največ|najvec|manj\s+kot|za)\s*$/iu;
/** Filler between a budget lead and the amount: "pod vašimi 5 €", "nad tvojim proračunom 5 €". */
const BUDGET_FILL = String.raw`(?:\s+(?:vaš\p{L}*|vas\p{L}*|tvoj\p{L}*|svoj\p{L}*|proračun\p{L}*|proracun\p{L}*|limit\p{L}*|mej\p{L}*))*`;
/** The amount is the user's limit, under it ("do", "pod", "največ", "manj kot"); "za" names a price here. */
const UNDER_BUDGET_RE = new RegExp(String.raw`(?<![\p{L}\d])(?:do|pod|največ|najvec|manj\s+kot)${BUDGET_FILL}\s*$`, "iu");
/** The amount is the user's limit, exceeded ("nad", "čez", "preko", "presega", "več kot"). */
const OVER_BUDGET_RE = new RegExp(String.raw`(?<![\p{L}\d])(?:nad|čez|cez|preko|prese\p{L}*|prekora\p{L}*|več\s+kot|vec\s+kot)${BUDGET_FILL}\s*$`, "iu");

/** A sentence that opens with the price verb and no subject: "Stane 0,99 €, …" speaks of the previous sentence's product. */
const SUBJECTLESS_PRICE_RE = /^[\s*_>-]*(?:in\s+|pa\s+)?(?:stane|stanejo|cena\s+(?:je|znaša|znasa))(?![\p{L}\d])/iu;

/** The product(s) a subjectless price sentence carries over: the last one the previous sentence names. */
function carriedSubject(sentence: string, previous: string | undefined, ledger: TurnLedger): string[] {
  if (!previous || !SUBJECTLESS_PRICE_RE.test(sentence)) return [];
  // R4-4: overlapping names resolve like a claim's own binding ("Instant kava Nescafé Classic" also matches "Classic
  // mleta kava XXL" from »kava« on; the name matched by the most words is the subject).
  return boundProducts({ kind: "money", raw: "", value: 0, index: previous.length }, productMentions(previous, ledger));
}

/**
 * One side of a comparison pair may belong to a product only the previous sentence names: "Paloma 4,69 € za 10 rolic,
 * Violeta 5,39 € za 20. Na rolico je Violeta cenejša, 0,27 € proti 0,47 €." Allowed only when the partner amount is
 * the bound product's own (price or derived), and the amount itself is a candidate owner's (`candidates`) that the
 * previous sentence names and this sentence does not bind. Returns those owners.
 */
function pairFromPrevious(c: Claim, bound: string[], candidates: string[], ledger: TurnLedger, ctx: MoneyCtx): string[] {
  const partner = ctx.pairPartner.get(c.index ?? 0);
  if (!partner || !bound.length || !ctx.previousNamed.length) return [];
  const pc = partner.value as number;
  const partnerOwners = ledger.hasMoney(pc) ? bound.filter((id) => ledger.isPriceOf(id, pc)) : (derivedOwners(partner, ctx.sentence, ctx, ledger) ?? []).filter((id) => bound.includes(id));
  if (!partnerOwners.length) return [];
  return candidates.filter((id) => ctx.previousNamed.includes(id) && !bound.includes(id));
}

function moneyViolation(c: Claim, mentions: Mention[], ledger: TurnLedger, ctx: MoneyCtx, subject: string[] = []): string | null {
  const cents = c.value as number;
  if (cents < 0) return "znesek ni v rezultatih orodij";
  const sentence = ctx.sentence;
  const named = [...new Set(mentions.map((m) => m.productId))];
  // "X je cenejše. Stane 0,99 €, Y pa 1,19 €.": with no name before the amount, it is X's price, not Y's (the next name).
  const bound = subject.length && !mentions.some((m) => m.index < (c.index ?? 0)) ? subject : boundProducts(c, mentions, sentence);
  const clause = clauseAround(sentence, c.index ?? 0, c.raw.length);
  const totalClause = TOTAL_WORD_RE.test(clause);
  if (!ledger.hasMoney(cents)) {
    // An amount bound to a product (and not stated as a total) must be derived from that product's own offer price.
    const boundPrices = bound.length && !totalClause ? ledger.offerPricesOf(bound) : [];
    const derived = derivedOwners(c, sentence, ctx, ledger, boundPrices);
    if (!derived) return "znesek ni v rezultatih orodij";
    if (!derived.length) return null; // a sum / difference: belongs to no single product
    if (bound.length && !bound.some((id) => derived.includes(id)) && !(ctx.paired.has(c.index ?? 0) && named.some((id) => derived.includes(id))) && !pairFromPrevious(c, bound, derived, ledger, ctx).length) return "cena ne pripada izdelku";
    return null;
  }
  // A total / budget belongs to no single product, but only as a total: an amount the sentence binds to a product as
  // its price ("imam 0,50 €" → "Mleko stane 0,50 €.") is a price claim and must be that product's price.
  // Totals a tool computed (basket sums, savings of a comparison) may be said of a product ("Pri X prihraniš 0,22 €").
  if (ledger.isTotal(cents)) {
    const budgetOnly = ledger.facts.every((f) => f.kind !== "total" || f.cents !== cents || f.label === "budget");
    if (!budgetOnly || totalClause || bound.some((id) => ledger.isPriceOf(id, cents))) return null;
    if (!bound.length) {
      // No product named: a budget amount is fine as a budget ("do 20 €"), not as some product's price ("Kava stane 20 €").
      if (ledger.pricedProductIds().some((id) => ledger.isPriceOf(id, cents))) {
        // also a real price: checked below like any price
      } else if (PRICE_VERB_RE.test(clause) && !BUDGET_LEAD_RE.test(sentence.slice(0, c.index ?? 0))) return "znesek proračuna ni cena izdelka";
      else return null;
    } else {
      // A product named with the user's budget as a limit, not as its price: "Pivo X je do 1 €" holds only when X's offer
      // price is within it; "6,57 €, kar je nad vašimi 5 €" only with a verified larger amount in the sentence.
      const before = sentence.slice(0, c.index ?? 0);
      if (UNDER_BUDGET_RE.test(before) && bound.every((id) => { const p = ledger.offerPricesOf([id]); return p.length > 0 && p.every((x) => x <= cents); })) return null;
      if (OVER_BUDGET_RE.test(before) && ctx.amounts.some((a) => a > cents && ledger.facts.some((f) => (f.kind === "price" || f.kind === "total") && f.cents === a && f.label !== "budget"))) return null;
    }
  }
  // A price belongs only to its own product: "Jogurt X stane <price of mleko Y>" is a swap.
  let owners = bound.length ? bound.filter((id) => ledger.isPriceOf(id, cents)) : ledger.pricedProductIds().filter((id) => ledger.isPriceOf(id, cents));
  // A comparison pair ("12,49 € proti 15,99 €") lists the prices of the products the sentence names, in either order.
  if (bound.length && !owners.length && ctx.paired.has(c.index ?? 0)) owners = named.filter((id) => ledger.isPriceOf(id, cents));
  if (bound.length && !owners.length) owners = pairFromPrevious(c, bound, ctx.previousNamed.filter((id) => ledger.isPriceOf(id, cents)), ledger, ctx);
  if (bound.length && !owners.length) return "cena ne pripada izdelku";
  // »Cenejše«: a price in the text must belong to a product below the ceiling (or the reference itself).
  if (ledger.ceilingCents() !== null && owners.length && !owners.some((id) => ledger.cheaperThanCeiling(id))) return "izdelek ni cenejši";
  // R5-2: under the user's carried price cap, a product priced above it is presented only as over the budget.
  if (ledger.budgetCapCents !== null && owners.length && owners.every((id) => ledger.overBudget(id)) && !BUDGET_GAP_RE.test(sentence)) return "izdelek presega proračun";
  return null;
}

/** Validate a whole text (used by the repair path and tests). */
export function validateText(text: string, ledger: TurnLedger): Violation[] {
  return splitSentences(text).flatMap((s, i, all) => validateSentence(s, ledger, i > 0 ? all[i - 1] : undefined));
}

// ---------------------------------------------------------------- fact provenance

type Owner = { kind: "product" | "recipe"; id: string };

/** The product or recipe a ledger ref points at (offer id → its product; "basket", "as_of", budgets → none). */
function ownerOfRef(ref: string): Owner | null {
  if (getProduct(ref)) return { kind: "product", id: ref };
  const offer = getOffer(ref);
  if (offer) return { kind: "product", id: offer.productId };
  if (getRecipe(ref)) return { kind: "recipe", id: ref };
  return null;
}

/** Every product / recipe a ledger fact of this claim's value belongs to. */
function claimOwners(c: Claim, ledger: TurnLedger): Owner[] {
  const out: Owner[] = [];
  for (const f of ledger.facts) {
    if (c.kind === "money" && f.kind === "price" && f.cents === c.value) out.push({ kind: "product", id: f.productId });
    else if (c.kind === "money" && f.kind === "total" && f.cents === c.value) {
      const o = ownerOfRef(f.ref);
      if (o) out.push(o);
    } else if (c.kind === "percent" && f.kind === "percent" && Math.abs(f.value - (c.value as number)) <= 0.5) out.push({ kind: "product", id: f.productId });
    else if (c.kind === "date" && f.kind === "date") {
      const v = c.value as string;
      if (v.startsWith("--") ? f.iso.slice(4, 10) === v.slice(1) : f.iso.slice(0, 10) === v) {
        const o = ownerOfRef(f.ref);
        if (o) out.push(o);
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((o) => (seen.has(`${o.kind}:${o.id}`) ? false : (seen.add(`${o.kind}:${o.id}`), true)));
}

/** How many of the owner's significant name (or recipe title) words the sentence contains. */
function nameHits(owner: Owner, words: string[]): { hit: number; need: number } {
  const name = owner.kind === "product" ? getProduct(owner.id)?.name : getRecipe(owner.id)?.title;
  const tokens = nameTokens(name ?? "");
  const hit = tokens.filter((t) => words.some((w) => wordMatches(w, t))).length;
  return { hit, need: Math.min(2, tokens.length) };
}

/**
 * Provenance of the facts in a final text: for every price, percent or date the text quotes, the products and recipes
 * whose ledger facts it was accepted against. Per sentence, the owners named there win (≥ min(2, name words), else the
 * best partial name match); with no name in the sentence a fact counts only when it has exactly one owner. Expired
 * offers and sibling offers in other catalogs count like any other (their facts are in the ledger too).
 */
export function factProvenance(text: string, ledger: TurnLedger): { productIds: string[]; recipeIds: string[] } {
  const productIds: string[] = [];
  const recipeIds: string[] = [];
  const add = (o: Owner) => {
    const list = o.kind === "product" ? productIds : recipeIds;
    if (!list.includes(o.id)) list.push(o.id);
  };
  for (const sentence of splitSentences(text)) {
    const claims = extractClaims(sentence).filter((c) => c.kind === "money" || c.kind === "percent" || c.kind === "date");
    if (!claims.length) continue;
    const words = [...sentence.matchAll(/[\p{L}\d]+/gu)].map((m) => foldWords(m[0]).join(""));
    for (const c of claims) {
      const owners = claimOwners(c, ledger);
      if (!owners.length) continue;
      const scored = owners.map((o) => ({ o, ...nameHits(o, words) }));
      const full = scored.filter((x) => x.need > 0 && x.hit >= x.need);
      if (full.length) {
        full.forEach((x) => add(x.o));
        continue;
      }
      const best = Math.max(...scored.map((x) => x.hit));
      if (best > 0) {
        const top = scored.filter((x) => x.hit === best);
        if (top.length <= 2) top.forEach((x) => add(x.o));
        continue;
      }
      if (owners.length === 1) add(owners[0]);
    }
  }
  return { productIds, recipeIds };
}

// ---------------------------------------------------------------- sentence splitting (shared with the stream gate)

const ABBREV = /(?:^|[\s(])(?:npr|itd|ipd|oz|št|tj|t\.i|prib|cca|ca|max|min|vkl|kos|str|gl|dr|mag|ga|g|jan|feb|mar|apr|avg|sept?|okt|nov|dec)\.$/i;
const LETTER_CHAIN_RE = /(?:^|[\s(])\p{Ll}\.[  ]?\p{Ll}\.$/u;

/**
 * Index just after the end of the first complete sentence in `buf`, or -1 when no sentence is confirmed yet.
 * A boundary is ". ! ? …" or a newline, confirmed by the next non-space character (uppercase letter, digit after
 * "!"/"?", list marker, directive "⟦" or a newline). Dots inside dates ("28. 10."), decimals and abbreviations are
 * not boundaries.
 */
export function sentenceEnd(buf: string, from = 0): number {
  for (let i = from; i < buf.length; i++) {
    const ch = buf[i];
    if (ch === "\n") return i + 1;
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…" && ch !== ":") continue;
    let j = i + 1;
    while (j < buf.length && /[.!?…)"»”']/.test(buf[j])) j++;
    const k = j;
    while (j < buf.length && (buf[j] === " " || buf[j] === " ")) j++;
    if (j >= buf.length) return -1; // need the next character to confirm
    if (j === k && buf[j] !== "\n") continue; // no whitespace after the dot → decimal, abbreviation, "28.10."
    const next = buf[j];
    if (ch === ":" && next !== "\n") continue;
    if (ch === ".") {
      const head = buf.slice(0, i + 1);
      if (/(?:^|[^\d])\d{1,2}\.$/.test(head) && /\d/.test(next)) continue; // "28. 10." date
      if (ABBREV.test(head)) continue;
      // R4-1: a chain of one-letter abbreviations ("3,5 % m. m.", "d. o. o.", "t. i.") does not end the sentence.
      if (LETTER_CHAIN_RE.test(head)) continue;
    }
    if (next === "\n" || next === "⟦" || next === "-" || next === "•" || next === "*" || /[\p{Lu}\d"„»(]/u.test(next)) return j;
  }
  return -1;
}

/** Split a complete text into sentences (the last chunk is included even without a terminal mark). */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let rest = text;
  for (;;) {
    const end = sentenceEnd(rest);
    if (end < 0) break;
    out.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest.trim()) out.push(rest);
  return out;
}
