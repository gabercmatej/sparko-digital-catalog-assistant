/**
 * S7 core pipeline: the answer validator (C2 / C3, review H2 / H3 / M5 / L3). Every number in the answer must come
 * from this turn, and it must be the right number for what the sentence says about it:
 *
 * - money is bound to what it describes. After an aggregate word ("skupaj", "ostane", "presega", "na osebo",
 *   "prihraniš", "razlika", "ceneje", …) it must equal a calculated result of that kind, with its sign: a remainder
 *   that is negative needs over-budget wording, "ostane 3,00 €" is wrong when the tool says −3,00 €. Otherwise it
 *   is bound to the products named in its clause (or the clause after it, the sentence, the previous sentence) and
 *   must be a price or line total of those products: a price moved to another product is blocked. Amounts the user
 *   stated count only as a budget ("od 20 €", "proračun", "imaš") — never as a price.
 * - money and percentages written in words ("dvanajst evrov", "petdeset odstotkov") are read too; a bare integer
 *   right after an aggregate word ("skupaj bo 12") must be that aggregate (or a counted quantity).
 * - percentages need a percent fact, a number in a shown name or a percentage the user stated; quantities a
 *   quantity / count fact, a name number or a user number.
 * - a date next to a product whose offer has validity facts must be one of those dates (or today / a user date);
 *   "trenutno / zdaj velja / aktualno" about such a product needs an offer that is current today (offerPhase).
 * - a sentence that says the list was changed ("dodal sem", "sem ti dal na seznam", "… sta zdaj na seznamu",
 *   "umaknil … in počistil", "količino sem povečal") is a claim: each claim needs an applied receipt of a matching
 *   op kind that touched the products the clause names. Questions, offers ("lahko", "bi", "želiš") and negated
 *   sentences are not claims. The engine replaces claim sentences with renderer-owned confirmations.
 * - a Moj katalog save is never claimed as done (it stays requested until the client confirms);
 * - no stock, allergen, nutrition or "SPAR does not sell" claims ("not in the supplied catalogs" is allowed).
 *
 * Product names are blanked before numbers are read, so "Mleko 3,5 % 1 l" never counts as an amount.
 * No regular expressions (C8): the scanners in ./text read characters.
 */
import type { ListOpKind } from "../contracts";
import { printedStatus } from "@/lib/offerPhase";
import { offerWord, productClaims, relativeDates, tenseClaim } from "./claims";
import type { FactLedger, IdFact } from "./facts";
import { fold, isDigit, isLetter, monthOf, numberWordValue, ordinalDayValue, scanDates, scanNumbers, scanNumberWords, splitSentences, words, type NumberToken } from "./text";

export type AmountKind = "money" | "percent" | "quantity" | "date" | "number";
export type AmountTrace = { raw: string; kind: AmountKind; factId: string | null; source: "fact" | "user" | "name" | "bare" | "none" };
export type Violation = { sentence: string; reason: string };
export type ValidationResult = {
  violations: Violation[];
  amounts: AmountTrace[];
  factIds: string[];
  /** Sentences (trimmed) that state a list change, supported or not: the engine replaces them with confirmations. */
  claims: string[];
};

/** What the applied receipts of this turn did: op kind and the products it touched ([] = any product, e.g. clear). */
export type TouchedOp = { op: ListOpKind; productIds: readonly string[]; qty?: number; from?: string };
/** One catalog search of the turn (search_products data): absence claims are checked against it. */
export type SearchEvidence = { matchQuality: "full" | "partial" | "fuzzy" | "none"; notInCatalog: boolean; unsatisfiedTerms: readonly string[] };
/** Built by ./evidence buildValidateOptions (engine and harness alike); every field but ledger / appliedOps is optional. */
export type ValidateOptions = {
  ledger: FactLedger;
  appliedOps: ReadonlySet<ListOpKind>;
  touched?: readonly TouchedOp[];
  /** To-buy lines after this turn's last receipt (or the stored list): state claims ("je na seznamu") are checked here. */
  listLines?: readonly { productId: string; packs: number }[];
  /** This turn's searches; when given, a catalog absence claim needs one with match_quality none / not_in_catalog. */
  searches?: readonly SearchEvidence[];
  /** Offers whose price needs the SPAR plus card. */
  cardOffers?: ReadonlySet<string>;
  /** Moj katalog saves the client confirmed in an earlier turn. */
  savedProductIds?: ReadonlySet<string>;
  spPlus?: boolean | null;
};

const QUANTITY_UNITS = new Set(["g", "kg", "dag", "mg", "ml", "l", "dl", "cl", "kos", "kosa", "kosov", "kosi", "pakiranje", "pakiranja", "pakiranj", "pakiranji", "x", "jajc", "rezin"]);
/** L3: absence is stated only as "not in the supplied catalogs"; "SPAR does not sell / has no …" is never known. */
const FORBIDDEN = ["ne prodaja", "ne prodajamo", "ne prodajajo", "spar nima", "spar tega nima"];
const SAVE_WORDS = ["shranil", "shranila", "shranjen", "shranjeno", "shranjena", "shranjeni"];
const NEGATIONS = new Set(["ne", "nisem", "ni", "nisi", "nismo", "niste", "nisva", "nista", "nobenega", "nic", "nisemo"]);
const CLAUSE_DELIMITERS = new Set([",", ";", ":", "–", "—", "("]);
const CONJUNCTIONS = new Set(["in", "ali", "pa", "torej", "kar", "ker", "ampak", "oziroma"]);

// ---------------------------------------------------------------------------------------------------------------
// Words and positions

/** Lower case, diacritics removed, one output char per input UTF-16 unit (positions stay aligned with the input). */
function foldSameLength(text: string): string {
  let out = "";
  for (const ch of text) {
    const base = ch.normalize("NFD")[0] ?? ch;
    const lower = base.toLowerCase();
    out += lower.length === ch.length ? lower : ch;
  }
  return out;
}

type Span = { w: string; start: number; end: number };

/** Runs of letters or digits of an already folded text, with positions. */
function spansOf(low: string): Span[] {
  const out: Span[] = [];
  let i = 0;
  while (i < low.length) {
    if (!isLetter(low[i]) && !isDigit(low[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < low.length && (isLetter(low[j]) || isDigit(low[j]))) j++;
    out.push({ w: low.slice(i, j), start: i, end: j });
    i = j;
  }
  return out;
}

function onlyLetters(w: string): boolean {
  for (const ch of w) if (!isLetter(ch)) return false;
  return w.length > 0;
}

function blankNames(sentence: string, names: Iterable<string>): string {
  let s = sentence;
  const low = () => foldSameLength(s);
  const sorted = [...names].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const needle = foldSameLength(name);
    let at = low().indexOf(needle);
    while (at >= 0) {
      s = s.slice(0, at) + " ".repeat(needle.length) + s.slice(at + needle.length);
      at = low().indexOf(needle, at + needle.length);
    }
  }
  return s;
}

/** Start of the clause that contains `pos` (after the last , ; : – — ( before it). */
function clauseStart(text: string, pos: number, from = 0): number {
  for (let i = pos - 1; i >= from; i--) if (CLAUSE_DELIMITERS.has(text[i])) return i + 1;
  return from;
}

/** End of the clause that contains `pos`. */
function clauseEnd(text: string, pos: number): number {
  for (let i = pos; i < text.length; i++) if (CLAUSE_DELIMITERS.has(text[i])) return i;
  return text.length;
}

// ---------------------------------------------------------------------------------------------------------------
// Product mentions

const NAME_STOP = new Set([
  "spar", "interspar", "eurospar", "despar", "plus", "bio", "eko", "brez", "pri", "iz", "za", "na", "od", "do", "po", "in", "ali", "ter", "z", "s", "v",
  "ob", "pod", "nad", "med", "the", "and", "with", "mini", "maxi", "extra", "class", "kos", "kosa", "kosov", "pakiranje", "pakiranja", "vrsta", "vrste", "razne",
  "razni", "izbrane", "izbrani", "akcija", "cena",
]);

function stemOf(word: string): string {
  return word.slice(0, word.length >= 7 ? 5 : word.length >= 5 ? 4 : 3);
}

type NameStems = { stems: Map<string, Set<string>>; shortWords: Map<string, Set<string>> };

/** Name stems per product, and per 3-letter stem the whole short name words behind it ("kru" -> "kruh"). */
function nameStems(names: ReadonlyMap<string, string>): NameStems {
  const stems = new Map<string, Set<string>>();
  const shortWords = new Map<string, Set<string>>();
  for (const [pid, name] of names) {
    for (const w of words(name)) {
      if (w.length < 3 || !onlyLetters(w) || NAME_STOP.has(w) || QUANTITY_UNITS.has(w)) continue;
      const stem = stemOf(w);
      const set = stems.get(stem) ?? new Set<string>();
      set.add(pid);
      stems.set(stem, set);
      if (stem.length === 3) shortWords.set(stem, (shortWords.get(stem) ?? new Set<string>()).add(w));
    }
  }
  return { stems, shortWords };
}

type Mention = { start: number; end: number; pids: Set<string> };

/**
 * Case endings a 3-letter stem may carry ("sir", "sira", "sirom"; "kava", "kavo"): a short stem is a whole word, so
 * "sirup" never names a cheese and "kavarna" never names coffee.
 */
const SHORT_STEM_ENDINGS = new Set(["", "a", "e", "i", "o", "u", "om", "em", "ov", "ev", "ih", "im", "ami", "ema", "oma", "ja", "je", "ju", "jo", "jem"]);

/** "sira" / "kruha" / "kavo" carry a short name word; "sirup" does not. */
function shortWordFits(w: string, stem: string, shortWords: ReadonlyMap<string, Set<string>>): boolean {
  if (SHORT_STEM_ENDINGS.has(w.slice(3))) return true;
  return [...(shortWords.get(stem) ?? [])].some((n) => w.startsWith(n) && SHORT_STEM_ENDINGS.has(w.slice(n.length)));
}

function mentionsOf(spans: readonly Span[], { stems, shortWords }: NameStems): Mention[] {
  const out: Mention[] = [];
  for (const s of spans) {
    if (s.w.length < 3 || !onlyLetters(s.w)) continue;
    const pids = new Set<string>();
    for (let k = 3; k <= Math.min(5, s.w.length); k++) {
      if (k === 3 && !shortWordFits(s.w, s.w.slice(0, 3), shortWords)) continue;
      for (const pid of stems.get(s.w.slice(0, k)) ?? []) pids.add(pid);
    }
    if (pids.size) out.push({ start: s.start, end: s.end, pids });
  }
  return out;
}

/** Words that may stand inside one product name between two name words ("Jogurt z jagodo"); never "in" / "ali". */
const NAME_JOINERS = new Set(["z", "s", "za", "iz", "na", "brez", "bio", "eko", "plus"]);

/**
 * "Alpsko mleko": the words of one name phrase narrow each other, so the shared noun "mleko" (every milk) resolves to
 * the product both words name. Only adjacent words narrow (at most one joiner between them, never "in" / "ali").
 */
function narrowByPhrase(ms: readonly Mention[], spans: readonly Span[]): Mention[] {
  const at = (m: Mention) => spans.findIndex((s) => s.start === m.start);
  const idx = ms.map(at);
  const adjacent = (a: number, b: number) => {
    const [lo, hi] = idx[a] < idx[b] ? [idx[a], idx[b]] : [idx[b], idx[a]];
    if (lo < 0 || hi - lo > 2) return false;
    return hi - lo === 1 || NAME_JOINERS.has(spans[lo + 1].w);
  };
  // phrases: runs of adjacent mentions
  const out = ms.map((m) => ({ ...m, pids: new Set(m.pids) }));
  let i = 0;
  while (i < ms.length) {
    let j = i;
    while (j + 1 < ms.length && adjacent(j, j + 1)) j++;
    if (j > i) {
      let common = new Set(ms[i].pids);
      for (let k = i + 1; k <= j; k++) common = new Set([...common].filter((p) => ms[k].pids.has(p)));
      if (common.size) for (let k = i; k <= j; k++) out[k].pids = new Set(common);
    }
    i = j + 1;
  }
  return out;
}

/**
 * The products a set of mentions names: one group per mention, duplicates dropped, and a group that only repeats a
 * narrower one ("Alpsko mleko … to mleko") dropped too. A group with several products is an ambiguous mention.
 */
function groupsOf(ms: readonly Mention[]): Set<string>[] {
  const sets = ms.map((m) => m.pids);
  const subset = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].every((p) => b.has(p));
  const out: Set<string>[] = [];
  for (const s of sets) {
    if (sets.some((o) => o.size < s.size && subset(o, s))) continue;
    if (out.some((o) => o.size === s.size && subset(o, s))) continue;
    out.push(s);
  }
  return out;
}

function unionPids(ms: readonly Mention[]): Set<string> {
  const out = new Set<string>();
  for (const m of ms) for (const p of m.pids) out.add(p);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Amount classes (what a money amount says it is)

type AmountClass = "total" | "remaining" | "over" | "per_person" | "savings" | "razlika" | "ceneje" | "drazje" | "budget" | "weak_total";
type TotalLabel = Extract<IdFact, { kind: "total" }>["label"];
const TOTAL_LABELS = new Set<TotalLabel>(["total", "regular_total", "total_with_card", "total_without_card", "line", "cost_of_used_portion"]);

const CLASS_PREFIXES: [AmountClass, string[]][] = [
  ["total", ["skupaj", "skupn", "celot"]],
  ["remaining", ["ostan", "preostan", "ostaja"]],
  ["over", ["preseg", "presez", "prekorac", "zmanjk", "manjk"]],
  ["savings", ["prihran"]],
  ["razlika", ["razlik"]],
  ["ceneje", ["ceneje", "cenejs"]],
  ["drazje", ["drazj"]],
  ["budget", ["proracun", "imas", "imate", "imam"]],
];
/** Classes a word right after the amount can carry ("0,30 € cenejše", "2,00 € na osebo", "0,50 € prihranka"). */
const TRAILING_CLASSES = new Set<AmountClass>(["ceneje", "drazje", "savings", "per_person", "razlika", "over"]);
const WEAK_TOTAL = ["znes", "znas", "racun"];
const PRICE_WORDS = ["cen", "stane", "stanej", "stal", "redn", "akcij"];
const PER_PERSON: [string, string[]][] = [
  ["na", ["osebo", "osebe"]],
  ["po", ["osebi"]],
  ["na", ["glavo"]],
  ["na", ["cloveka"]],
];

function classesOfWords(ws: readonly Span[]): { classes: Set<AmountClass>; at: Map<AmountClass, number> } {
  const classes = new Set<AmountClass>();
  const at = new Map<AmountClass, number>();
  const put = (c: AmountClass, pos: number) => {
    classes.add(c);
    at.set(c, Math.max(at.get(c) ?? -1, pos));
  };
  ws.forEach((s, i) => {
    for (const [c, prefixes] of CLASS_PREFIXES) if (prefixes.some((p) => s.w.startsWith(p))) put(c, s.start);
    if (s.w === "voljo" && ws[i - 1]?.w === "na") put("budget", s.start);
    for (const [prep, nouns] of PER_PERSON) if (s.w === prep && nouns.includes(ws[i + 1]?.w ?? "")) put("per_person", s.start);
  });
  if (!classes.size) ws.forEach((s) => WEAK_TOTAL.some((p) => s.w.startsWith(p)) && put("weak_total", s.start));
  return { classes, at };
}

// ---------------------------------------------------------------------------------------------------------------
// Money tokens

function isMoney(n: NumberToken): boolean {
  if (n.unit === "€" || n.euroBefore) return true;
  if (n.unit.startsWith("eur") || n.unit.startsWith("evr") || n.unit.startsWith("cent")) return true;
  if (QUANTITY_UNITS.has(n.unit) || isPercent(n)) return false;
  return n.decimals === 2 && n.raw.includes(",");
}

function isPercent(n: NumberToken): boolean {
  return n.unit === "%" || n.unit.startsWith("odstot") || n.unit.startsWith("procent");
}

function moneyCents(n: NumberToken): number {
  return n.unit.startsWith("cent") ? Math.round(n.value) : n.cents;
}

type TokenKind = "money" | "percent" | "quantity" | "bare" | "number";

function kindOf(n: NumberToken): TokenKind {
  if (isMoney(n)) return "money";
  if (isPercent(n)) return "percent";
  if (QUANTITY_UNITS.has(n.unit) || n.decimals > 0) return "quantity";
  if (!n.euroBefore && (n.unit === "" || CONJUNCTIONS.has(n.unit))) return "bare";
  return "number";
}

// ---------------------------------------------------------------------------------------------------------------
// Price roles: which price of an offer an amount says it is (regular or promotional, with or without the card)

type PriceRole = "regular" | "promo" | null;
type CardMark = "with" | "without" | null;
/** Role clauses end at , ; ( – — but not at ":" ("Redna cena: 1,29 €" keeps its word). */
const ROLE_DELIMITERS = new Set([",", ";", "–", "—", "(", ")"]);

function roleClause(text: string, pos: number): { from: number; to: number } {
  let from = 0;
  for (let i = pos - 1; i >= 0; i--)
    if (ROLE_DELIMITERS.has(text[i])) {
      from = i + 1;
      break;
    }
  let to = text.length;
  for (let i = pos; i < text.length; i++)
    if (ROLE_DELIMITERS.has(text[i])) {
      to = i;
      break;
    }
  return { from, to };
}

function isFull(w: string): boolean {
  return w.startsWith("poln") && w.length <= 6;
}

/** The role one word gives the amount after it ("redna", "običajno", "akcijska", "znižana", "zdaj", "brez akcije"). */
function roleWord(ws: readonly Span[], k: number): PriceRole {
  const w = ws[k].w;
  if (w.startsWith("redn") || w.startsWith("obicajn") || w.startsWith("prvotn") || isFull(w)) return "regular";
  if (w.startsWith("akcij") || w.startsWith("popust")) return ws[k - 1]?.w === "brez" ? "regular" : "promo";
  if (w.startsWith("znizan") || w.startsWith("trenutn") || w === "zdaj" || w === "sedaj") return "promo";
  return null;
}

/** Nearest role word before the amount; "namesto" / "prej" count only right before it. */
function roleBefore(before: readonly Span[]): PriceRole {
  for (let k = before.length - 1; k >= 0; k--) {
    const w = before[k].w;
    if (w === "namesto" || w === "prej") {
      if (before.length - 1 - k <= 2) return "regular";
      continue;
    }
    const r = roleWord(before, k);
    if (r) return r;
  }
  return null;
}

/** "0,99 € v akciji", "0,99 € akcijska cena", "1,29 € po redni ceni". */
function roleAfter(after: readonly Span[]): PriceRole {
  for (let k = 0; k < Math.min(3, after.length); k++) {
    const w = after[k].w;
    if (w === "namesto") return null;
    if ((w === "akciji" || w === "akcijo") && (after[k - 1]?.w === "v" || after[k - 1]?.w === "na")) return "promo";
    if (w.startsWith("akcijsk")) return "promo";
    if (w.startsWith("redn") && after[k - 1]?.w === "po") return "regular";
  }
  return null;
}

/** Card marks of a span list: "s kartico" / "SPAR plus" (with), "brez kartice", "ne glede na kartico", "brez nje", "vsi kupci" (without). */
function cardMarks(ws: readonly Span[]): { pos: number; mark: Exclude<CardMark, null> }[] {
  const out: { pos: number; mark: Exclude<CardMark, null> }[] = [];
  ws.forEach((s, k) => {
    const w = s.w;
    const next = ws[k + 1]?.w ?? "";
    if (w.startsWith("kartic") || (w === "spar" && next === "plus")) {
      const before = ws.slice(Math.max(0, k - 3), k).map((x) => x.w);
      const without = before.includes("brez") || before.some((x) => x.startsWith("nima")) || before.some((x, j) => x === "ne" && before[j + 1] === "glede");
      out.push({ pos: s.start, mark: without ? "without" : "with" });
    } else if (w === "brez" && (next === "nje" || next === "njega")) out.push({ pos: s.start, mark: "without" });
    else if ((w === "vsi" || w === "vsem" || w === "vse") && next.startsWith("kupc")) out.push({ pos: s.start, mark: "without" });
  });
  return out;
}

function nearestMark(marks: readonly { pos: number; mark: Exclude<CardMark, null> }[], pos: number, from: number, to: number): CardMark {
  const pick = (ms: readonly { pos: number; mark: Exclude<CardMark, null> }[]) =>
    ms.length ? ms.reduce((a, b) => (Math.abs(b.pos - pos) < Math.abs(a.pos - pos) ? b : a)).mark : null;
  return pick(marks.filter((m) => m.pos >= from && m.pos < to)) ?? pick(marks);
}

// ---------------------------------------------------------------------------------------------------------------
// Offer phase (M5): what a clause says about when an offer runs

/** Words that put a clause in the past, the future or another catalog: it does not describe the offer as running now. */
const NOT_NOW_STEMS = ["bil", "veljal", "koncal", "potekl", "iztekl", "minil", "zacne", "prihodnj", "naslednj", "prejsnj", "arhiv", "kmalu"];
const NOT_NOW_WORDS = new Set(["bo", "bodo", "bosta", "sele", "od", "niso", "nima", "nimajo"]);
const COPULA = new Set(["je", "so", "sta"]);

type PhaseClaim = { current: boolean; endsToday: boolean; endsMonth: boolean; endsWeek: boolean };

/**
 * What one clause claims about the offer's phase: running now ("trenutno", "ta teden", "še v akciji", "že na voljo",
 * "je v akciji", "danes"), or ending today / at the end of the month / week. A past, future, negated or archive clause
 * claims none of it. `hasDate`: the clause states a date, so its "danes" is today's date, not the offer's.
 */
function phaseClaim(ws: readonly string[], hasDate: boolean): PhaseClaim {
  const none = { current: false, endsToday: false, endsMonth: false, endsWeek: false };
  if (ws.some((w) => NEGATIONS.has(w) || NOT_NOW_WORDS.has(w) || NOT_NOW_STEMS.some((s) => w.startsWith(s)))) return none;
  const near = (i: number, k: number, p: (w: string) => boolean) => ws.slice(i + 1, i + 1 + k).some(p);
  const isAkcij = (w: string) => w.startsWith("akcij");
  const current =
    ws.some((w) => w.startsWith("trenutn") || w.startsWith("aktualn") || w.startsWith("zacel")) ||
    ws.some((w, i) => w === "velja" && (["zdaj", "sedaj", "se", "danes"].includes(ws[i - 1] ?? "") || ["zdaj", "sedaj"].includes(ws[i + 1] ?? ""))) ||
    (ws.some(isAkcij) && ws.some((w) => w === "zdaj" || w === "sedaj")) ||
    ws.some((w, i) => w === "ta" && ws[i + 1] === "teden") ||
    (!hasDate && ws.includes("danes")) ||
    ws.some((w, i) => w === "se" && near(i, 2, (x) => isAkcij(x) || x === "velja" || x === "voljo")) ||
    (ws.includes("ze") && ws.some((w) => isAkcij(w) || w === "voljo" || w === "velja")) ||
    (ws.some((w) => isAkcij(w) || w.startsWith("znizan")) && ws.some((w) => COPULA.has(w)));
  const endsToday =
    ws.some((w, i) => w === "danes" && ws[i - 1] === "se" && ["samo", "le"].includes(ws[i - 2] ?? "")) ||
    ws.some((w, i) => w === "zadnji" && ws[i + 1] === "dan");
  const toEndOf = (stem: string) => ws.some((w, i) => w === "do" && ws[i + 1] === "konca" && (ws[i + 2] ?? "").startsWith(stem));
  return { current, endsToday, endsMonth: toEndOf("mesec"), endsWeek: toEndOf("tedn") };
}

/** ISO day `days` after `iso`. */
function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "3" or "tri" as a count, else null. */
function countValue(w: string): number | null {
  if (w && [...w].every(isDigit)) return Number(w);
  return numberWordValue(w);
}

/** Last day of the month of `iso`, and the Sunday of its week. */
function monthEnd(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}
function weekEnd(iso: string): string {
  const day = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return addDays(iso, (7 - day) % 7);
}

const ORDINAL_DATE_BEFORE = new Set(["do", "od", "dne"]);

// ---------------------------------------------------------------------------------------------------------------
// Claims no tool can back (H-4): product attributes, store stock, "SPAR doesn't sell it", Moj katalog saves

/** The clauses of a folded text (split at , ; : – — ( ), with their words. */
function clausesOf(low: string, spans: readonly Span[]): { from: number; to: number; ws: string[] }[] {
  const out: { from: number; to: number; ws: string[] }[] = [];
  let from = 0;
  while (from <= low.length) {
    const to = clauseEnd(low, from);
    const f = from;
    const ws = spans.filter((s) => s.start >= f && s.end <= to).map((s) => s.w);
    if (ws.length) out.push({ from, to, ws });
    from = to + 1;
  }
  return out;
}

/** Product attributes and stock: no catalog tool returns them, so the answer may not state them. */
const ATTRIBUTE_STEMS = ["glut", "laktoz", "vegan", "vegetar", "alerg", "oresc", "kalorij", "kcal", "beljakovin", "vlaknin", "zalog", "razprodan"];
const STORE_STOCK = new Set(["imajo", "dovolj", "nekaj"]);
/** A clause that says the data is missing, points to the label, or asks: it states no attribute. */
const NO_DATA_STEMS = ["podatk", "deklaracij", "embalaz", "preveri", "izogib", "vprasa", "poklic", "pozanima"];
const QUESTION_START = new Set(["ali", "ce", "ko"]);

function noData(ws: readonly string[]): boolean {
  if (QUESTION_START.has(ws[0] ?? "")) return true;
  if (ws.some((w) => w === "nimam" || NO_DATA_STEMS.some((s) => w.startsWith(s)))) return true;
  return ws.some((w, i) => w === "ne" && ["vem", "pise", "morem", "pomeni"].includes(ws[i + 1] ?? ""));
}

/**
 * "Milka je brez glutena", "zaloge so omejene", "v trgovini imajo še nekaj": the attribute or stock word, or null.
 * An attribute word that the name of a product in the sentence also carries is backed by that name.
 */
function attributeClaim(ws: readonly string[], nameWords: readonly string[]): string | null {
  if (noData(ws)) return null;
  const attr = ws.find((w) => ATTRIBUTE_STEMS.some((s) => w.startsWith(s) && !nameWords.some((n) => n.startsWith(s))));
  if (attr) return attr;
  return ws.some((w) => w.startsWith("trgovin")) ? (ws.find((w) => STORE_STOCK.has(w)) ?? null) : null;
}

const ABSENCE_NEGATIONS = new Set([...NEGATIONS, "nimajo", "nima", "nimamo", "nimate", "niso", "nikjer", "nobeni", "nobene", "nobenem"]);
const CATALOG_STEMS = ["katalog", "letak"];

/**
 * "Tega pri Sparu nimajo", "v trgovinah SPAR ne boš dobil", "ne obstaja v nobeni trgovini", "pri nas nimamo":
 * a negated clause about SPAR's range or its stores (not the catalogs, not the SPAR plus card).
 */
function storeAbsence(ws: readonly string[]): boolean {
  if (!ws.some((w) => ABSENCE_NEGATIONS.has(w))) return false;
  if (ws.some((w) => CATALOG_STEMS.some((s) => w.startsWith(s)))) return false;
  const spar = ws.some((w, i) => w.startsWith("spar") && ws[i + 1] !== "plus");
  return (
    spar ||
    ws.some((w) => w.startsWith("trgovin") || w.startsWith("asortiman")) ||
    ws.some((w, i) => w === "pri" && ws[i + 1] === "nas") ||
    ws.some((w, i) => w === "ne" && (ws[i + 1] === "obstaja" || ws[i + 1] === "vodi"))
  );
}

/** "Kokosovega mleka ni v katalogih", "nisem ga našel", "ne najdem": a negated clause about the catalogs or the search. */
function catalogAbsence(ws: readonly string[]): boolean {
  if (!ws.some((w) => ABSENCE_NEGATIONS.has(w))) return false;
  return ws.some((w) => CATALOG_STEMS.some((s) => w.startsWith(s)) || w.startsWith("nasel") || w.startsWith("nasl") || w === "najdem" || w === "najti");
}

/** A save that is only offered, asked or denied ("lahko ga shraniš", "ga nisem shranil") is not claimed as done. */
const NOT_DONE = new Set(["lahko", "bi", "naj", "zelis", "zelite", "hoces", "hocete", "ce", "morda", "mogoce"]);

// ---------------------------------------------------------------------------------------------------------------
// List-change claims (H2)

/** Participles that state a list change, and the op kinds that make each true ("any" = from the list-word context). */
const CLAIM_LEXICON: { stems: string[]; ops: ListOpKind[] | "any"; needsListWord: boolean }[] = [
  { stems: ["dodal", "dodan", "dodajam"], ops: ["add", "set_quantity"], needsListWord: false },
  { stems: ["pripel", "vpisal", "vpisan", "uvrstil", "uvrscen"], ops: ["add", "set_quantity"], needsListWord: true },
  { stems: ["odstranil", "odstranjen", "izbrisal", "izbrisan", "pobrisal", "pobrisan", "zbrisal", "zbrisan", "umaknil", "umaknjen"], ops: ["remove", "clear"], needsListWord: false },
  { stems: ["zamenjal", "zamenjan"], ops: ["replace"], needsListWord: false },
  { stems: ["nastavil", "nastavljen"], ops: ["set_quantity"], needsListWord: true },
  { stems: ["oznacil", "oznacen"], ops: ["mark_have"], needsListWord: false },
  { stems: ["razveljavil"], ops: ["undo"], needsListWord: false },
  { stems: ["izpraznil", "izpraznjen", "pocistil", "pociscen"], ops: ["clear"], needsListWord: false },
  { stems: ["povecal", "povecan"], ops: ["set_quantity", "add"], needsListWord: true },
  { stems: ["zmanjsal", "zmanjsan"], ops: ["set_quantity", "remove"], needsListWord: true },
  { stems: ["spremenil", "spremenjen", "posodobil", "posodobljen", "dopolnil", "dopolnjen"], ops: "any", needsListWord: true },
];
const ALL_OPS: ListOpKind[] = ["add", "remove", "replace", "set_quantity", "mark_have", "clear", "undo"];
const NOT_A_CLAIM = new Set(["lahko", "bi", "naj", "zelis", "zelite", "hoces", "hocete", "morda", "mogoce", "ce", "ko", "bom", "bos", "bo", "bomo", "boste", "bodo", "bova"]);
const AUX = new Set(["sem", "sva", "smo"]);
const CLITICS = new Set(["ti", "ga", "ji", "jih", "mu", "vam", "se", "si", "jo", "ju", "mi", "nam"]);
const READ_ONLY = ["preveril", "pogledal", "pregledal", "nasel", "poiskal", "izracunal", "primerjal", "bil"];

function isListWord(w: string): boolean {
  return w.startsWith("seznam") || w.startsWith("kolicin") || w.startsWith("kosaric");
}

function contextOps(ws: readonly string[]): ListOpKind[] {
  const j = ws.findIndex(isListWord);
  if (j < 0) return ALL_OPS;
  if (ws[j].startsWith("kolicin")) return ["set_quantity", "add"];
  const before = ws.slice(Math.max(0, j - 2), j);
  if (before.includes("na")) return ["add", "set_quantity", "replace"];
  if (before.includes("s") || before.includes("z")) return ["remove", "clear", "replace", "mark_have"];
  return ALL_OPS;
}

function isGenericParticiple(ws: readonly string[], i: number, stems: ReadonlyMap<string, Set<string>>): boolean {
  const w = ws[i];
  if (w.length < 3 || !onlyLetters(w)) return false;
  if (!(w.endsWith("l") || w.endsWith("la") || w.endsWith("lo") || w.endsWith("li") || w.endsWith("le"))) return false;
  if (w === "zelo" || w === "malo" || w === "celo" || w.endsWith("koli") || READ_ONLY.some((r) => w.startsWith(r))) return false;
  for (let k = 3; k <= Math.min(5, w.length); k++) if (stems.has(w.slice(0, k))) return false;
  const next = ws[i + 1] ?? "";
  if (next.length >= 4 && (next.endsWith("ti") || next.endsWith("ci"))) return false;
  if (i === 0 && AUX.has(next)) return true;
  for (let back = 1; back <= 3; back++) {
    const a = ws[i - back];
    if (a === undefined) return false;
    if (AUX.has(a)) return true;
    if (!CLITICS.has(a)) return false;
  }
  return false;
}

/** A list claim: a change ("dodal sem"), or a list state ("je na seznamu", "ni več na seznamu", "seznam je prazen", "ni na seznamu"). */
type ClaimKind = "action" | "present" | "gone" | "empty" | "absent";
type Claim = { word: string; ops: ListOpKind[]; groups: Set<string>[]; kind: ClaimKind; only: boolean };

const ONLY_WORDS = new Set(["samo", "le", "edino"]);
const GO_VERBS = new Set(["gre", "gredo", "grejo"]);
const EMPTY_WORDS = new Set(["prazen", "prazna", "prazno", "izpraznjen", "izpraznjena"]);

/** "na (tvojem) seznamu", "gre na seznam", "je not", "med izdelki, ki jih moraš kupiti": the clause puts products on the list. */
function saysOnList(ws: readonly string[], sentenceWs: readonly string[]): boolean {
  return ws.some((w, j) => {
    if (w === "seznamu") return ws.slice(Math.max(0, j - 3), j).includes("na");
    if (w === "seznam") return ws[j - 1] === "na" && ws.slice(0, j).some((x) => GO_VERBS.has(x));
    if (w === "not") return true;
    const next = ws[j + 1] ?? "";
    return w === "med" && (next.startsWith("izdel") || next.startsWith("stvar")) && sentenceWs.some((x) => x.startsWith("kupi"));
  });
}

function claimsOf(sentence: string, low: string, stems: ReadonlyMap<string, Set<string>>, mentions: readonly Mention[]): Claim[] {
  if (sentence.trimEnd().endsWith("?")) return [];
  const all = spansOf(low);
  const sentenceWs = all.map((s) => s.w);
  const sentenceHasNow = sentenceWs.some((w) => w === "zdaj" || w === "sedaj");
  const out: Claim[] = [];
  let from = 0;
  while (from <= low.length) {
    const to = clauseEnd(low, from);
    const clauseFrom = from;
    const spans = all.filter((s) => s.start >= clauseFrom && s.end <= to);
    from = to + 1;
    const ws = spans.map((s) => s.w);
    if (!ws.length || ws[0] === "ali" || ws[0] === "ki" || ws.some((w) => NOT_A_CLAIM.has(w))) continue;
    const clauseMentions = mentions.filter((m) => m.start >= clauseFrom && m.end <= to);
    const groups = (clauseMentions.length ? clauseMentions : mentions).map((m) => m.pids);
    const hasListWord = ws.some(isListWord);
    const negated = ws.some((x) => NEGATIONS.has(x));
    const negatedBefore = (i: number) => ws.slice(0, i).some((x) => NEGATIONS.has(x));
    const only = ws.some((w) => ONLY_WORDS.has(w));
    const push = (word: string, ops: ListOpKind[], kind: ClaimKind, gs = groups) => out.push({ word, ops, groups: gs, kind, only });
    let claimed = false;
    ws.forEach((w, i) => {
      const entry = CLAIM_LEXICON.find((e) => e.stems.some((s) => w.startsWith(s)));
      if (entry) {
        if (negatedBefore(i) || (entry.needsListWord && !hasListWord)) return;
        push(w, entry.ops === "any" ? contextOps(ws) : entry.ops, "action");
        claimed = true;
        return;
      }
      if (hasListWord && !negatedBefore(i) && isGenericParticiple(ws, i, stems)) {
        push(w, contextOps(ws), "action");
        claimed = true;
      }
    });
    if (claimed) continue;
    const listWord = ws.find(isListWord) ?? "seznam";
    if (negated) {
      if (!hasListWord || !groups.length || !saysOnList(ws, sentenceWs)) continue;
      if (ws.includes("vec")) push(`ni vec ${listWord}`, ["remove", "clear", "replace", "mark_have"], "gone");
      else push(`ni ${listWord}`, [], "absent");
      continue;
    }
    if (hasListWord && ws.some((w) => EMPTY_WORDS.has(w))) push(listWord, ["clear"], "empty", []);
    else if (groups.length && saysOnList(ws, sentenceWs)) push(ws.includes("not") ? "not" : listWord, ["add", "set_quantity", "replace"], "present");
    else if (hasListWord && sentenceHasNow && groups.length) push(listWord, contextOps(ws), "action");
  }
  return out;
}

type ListLines = readonly { productId: string; packs: number }[] | undefined;

/** How a claim is backed: by an applied receipt of this turn, by the list as it stands, or not at all (null). */
function claimSupport(c: Claim, touched: readonly TouchedOp[], listLines: ListLines): "receipt" | "list" | null {
  const onList = (g: ReadonlySet<string>) => !!listLines && listLines.some((l) => g.has(l.productId));
  if (c.kind === "absent") return c.groups.some(onList) ? null : "list";
  const compatible = touched.filter((t) => c.ops.includes(t.op));
  if (c.kind === "empty") {
    if (compatible.length) return "receipt";
    return !touched.length && listLines && listLines.length === 0 ? "list" : null;
  }
  // "odstranil sem samo jajca" is not what a clear did
  if (c.only && c.ops.includes("remove") && compatible.length && compatible.every((t) => t.op === "clear")) return null;
  const covers = (t: TouchedOp, g: ReadonlySet<string>) => {
    if (t.productIds.length === 0) return true;
    if (t.op === "replace" && t.from && c.kind === "gone") return g.has(t.from);
    if (t.op === "replace" && t.from && c.kind === "present") return t.productIds.some((p) => p !== t.from && g.has(p));
    return t.productIds.some((p) => g.has(p));
  };
  const byReceipt = (g: ReadonlySet<string>) => compatible.some((t) => covers(t, g));
  // a replace names the old and the new product: either one is enough
  const replaceOnly = c.ops.length === 1 && c.ops[0] === "replace";
  if (compatible.length && (!c.groups.length || (replaceOnly ? c.groups.some(byReceipt) : c.groups.every(byReceipt)))) return "receipt";
  if (c.kind === "present" && listLines && c.groups.length && c.groups.every((g) => byReceipt(g) || onList(g))) return "list";
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// List quantities ("dodal sem tri mleka" must match the receipt)

const MEASURE_UNITS = new Set(["g", "kg", "dag", "mg", "ml", "l", "dl", "cl", "jajc", "rezin"]);
const NOT_COUNT = ["evr", "eur", "cent", "odstot", "procent", "%", "€", "dni", "dan", "minut", "ur", "tedn", "let", "mesec", "krat", "oseb", "stran", "decembr", "januar", "novembr"];
const EACH = ["vsak", "vsako", "vsake", "vsakega"];

type CountToken = { start: number; end: number; value: number; raw: string; digits: boolean };

/** Counts a list claim states: digits or number words that are not money, percent, a measure or a date. */
function countTokens(body: string, spans: readonly Span[], inDate: (start: number, end: number) => boolean): CountToken[] {
  const out: CountToken[] = [];
  const counts = (unit: string) => !MEASURE_UNITS.has(unit) && !NOT_COUNT.some((p) => unit.startsWith(p));
  for (const n of scanNumbers(body)) {
    if (n.decimals > 0 || n.negative || n.euroBefore || isLetter(body[n.start - 1]) || inDate(n.start, n.end) || !counts(n.unit)) continue;
    out.push({ start: n.start, end: n.end, value: n.value, raw: n.raw, digits: true });
  }
  spans.forEach((s, i) => {
    const v = onlyLetters(s.w) ? numberWordValue(s.w) : null;
    if (v !== null && counts(spans[i + 1]?.w ?? "")) out.push({ start: s.start, end: s.end, value: v, raw: s.w, digits: false });
  });
  return out;
}

/** The product groups a count talks about: the mention right after it, "vsakega po N", the mention before it, the only product. */
function countGroups(t: CountToken, spans: readonly Span[], mentions: readonly Mention[]): Set<string>[] {
  const between = (a: number, b: number) => spans.filter((s) => s.start >= a && s.end <= b).length;
  const after = mentions.find((m) => m.start >= t.end && between(t.end, m.start) <= 2);
  if (after) return [after.pids];
  const before = spans.filter((s) => s.end <= t.start).map((s) => s.w);
  if (before[before.length - 1] === "po" && EACH.includes(before[before.length - 2] ?? "")) return mentions.map((m) => m.pids);
  const prev = [...mentions].reverse().find((m) => m.end <= t.start && between(m.end, t.start) <= 3);
  if (prev) return [prev.pids];
  const all = unionPids(mentions);
  return all.size === 1 ? [all] : [];
}

/** "Barcaffe 400 g": a number right after a mention keeps only the products whose name has it. */
function narrowByNumber(ms: readonly Mention[], spans: readonly Span[], names: ReadonlyMap<string, string>): Mention[] {
  return ms.map((m) => {
    if (m.pids.size < 2) return m;
    const next = spans.find((s) => s.start >= m.end);
    if (!next || next.start - m.end > 2 || !isDigit(next.w[0])) return m;
    const keep = [...m.pids].filter((p) => words(names.get(p) ?? "").includes(next.w));
    return keep.length && keep.length < m.pids.size ? { ...m, pids: new Set(keep) } : m;
  });
}

// ---------------------------------------------------------------------------------------------------------------

export function validateAnswer(text: string, opts: ValidateOptions): ValidationResult {
  const { ledger, appliedOps } = opts;
  const touched: readonly TouchedOp[] = opts.touched ?? [...appliedOps].map((op) => ({ op, productIds: [] }));
  const totals = ledger.facts.filter((f): f is Extract<IdFact, { kind: "total" }> => f.kind === "total");
  const prices = ledger.facts.filter((f): f is Extract<IdFact, { kind: "price" }> => f.kind === "price");
  const percentIds = new Map<number, string>();
  const quantityIds = new Map<number, string>();
  const dateFacts = ledger.facts.filter((f): f is Extract<IdFact, { kind: "date" }> => f.kind === "date");
  const offersOf = new Map<string, Set<string>>();
  for (const f of ledger.facts) {
    if (f.kind === "percent" && !percentIds.has(f.value)) percentIds.set(f.value, f.id);
    if (f.kind === "quantity" && !quantityIds.has(f.amount)) quantityIds.set(f.amount, f.id);
    if (f.kind === "count" && !quantityIds.has(f.value)) quantityIds.set(f.value, f.id);
    if (f.kind === "price" || f.kind === "percent") {
      const set = offersOf.get(f.productId) ?? new Set<string>();
      set.add(f.offerId);
      offersOf.set(f.productId, set);
    }
  }
  const datesByRef = new Map<string, Extract<IdFact, { kind: "date" }>[]>();
  for (const d of dateFacts) datesByRef.set(d.ref, [...(datesByRef.get(d.ref) ?? []), d]);
  /**
   * The discounts of some products: their percent facts and the percentages their promo / regular prices imply
   * (rounded either way). `none`: no product given, or none of them has a percent or a regular price (no binding).
   */
  const percentsOf = (pids: ReadonlySet<string>) => {
    const ids = new Map<number, string>();
    const derived = new Set<number>();
    for (const f of ledger.facts) if (f.kind === "percent" && pids.has(f.productId) && !ids.has(f.value)) ids.set(f.value, f.id);
    for (const pid of pids)
      for (const o of offersOf.get(pid) ?? []) {
        const price = prices.find((p) => p.offerId === o && p.productId === pid && p.label === "price")?.cents;
        const regular = prices.find((p) => p.offerId === o && p.productId === pid && p.label === "regular")?.cents;
        if (price === undefined || !regular || regular <= price) continue;
        const pct = ((regular - price) / regular) * 100;
        derived.add(Math.round(pct)).add(Math.floor(pct)).add(Math.ceil(pct));
      }
    return { ids, derived, none: !pids.size || (!ids.size && !derived.size) };
  };
  const nameNumbers = ledger.nameNumbers();
  const stems = nameStems(ledger.names);
  const pricedProducts = new Set(prices.map((p) => p.productId));

  const violations: Violation[] = [];
  const amounts: AmountTrace[] = [];
  const claims: string[] = [];
  const used = new Set<string>();
  const trace = (raw: string, kind: AmountKind, factId: string | null, source: AmountTrace["source"]) => {
    amounts.push({ raw, kind, factId, source });
    if (factId) used.add(factId);
  };

  // the promotional price of each offer, and the offers that also have a regular price
  const offerPrice = new Map<string, number>();
  const offerHasRegular = new Set<string>();
  for (const p of prices) {
    if (p.label === "price" && !offerPrice.has(p.offerId)) offerPrice.set(p.offerId, p.cents);
    if (p.label === "regular") offerHasRegular.add(p.offerId);
  }
  const answerFolded = fold(text);
  const answerNamesCard = answerFolded.includes("kartic") || answerFolded.includes("spar plus");

  /** Per money amount: why a fact does not fit what the sentence says about the amount (role / card), or null. */
  let misfit: (f: IdFact) => string | null = () => null;
  let misfitSeen: string | null = null;
  const fits = (f: IdFact) => {
    const m = misfit(f);
    if (m) misfitSeen ??= m;
    return !m;
  };

  const totalWith = (label: (l: TotalLabel) => boolean, match: (cents: number) => boolean) => totals.find((f) => label(f.label) && match(f.cents) && fits(f));
  const budgetFact = (c: number) => totalWith((l) => l === "budget", (x) => x === c);

  /** The fact a class accepts for signed amount `v` (cents), or null. */
  const classFact = (cls: AmountClass, v: number, mentioned: ReadonlySet<string>): IdFact | null => {
    const abs = Math.abs(v);
    switch (cls) {
      case "total":
        return totalWith((l) => TOTAL_LABELS.has(l), (x) => x === v) ?? null;
      case "weak_total":
        return totalWith((l) => TOTAL_LABELS.has(l), (x) => x === v) ?? prices.find((p) => mentioned.has(p.productId) && p.cents === v && fits(p)) ?? null;
      case "remaining":
        return v >= 0 ? (totalWith((l) => l === "remaining_budget", (x) => x === v) ?? null) : null;
      case "over":
        return totalWith((l) => l === "remaining_budget", (x) => x < 0 && -x === abs) ?? null;
      case "per_person":
        return totalWith((l) => l === "cost_per_person", (x) => x === v) ?? null;
      case "savings":
        return (
          totalWith((l) => l === "savings", (x) => Math.abs(x) === abs) ??
          totalWith((l) => l === "delta_if_replace", (x) => -x === v) ??
          totalWith((l) => l === "difference" || l === "pairwise_difference", (x) => Math.abs(x) === abs) ??
          null
        );
      case "razlika":
        return totalWith((l) => l === "difference" || l === "pairwise_difference" || l === "delta_if_replace" || l === "savings", (x) => Math.abs(x) === abs) ?? null;
      case "ceneje":
      case "drazje":
        return (
          totalWith((l) => l === "delta_if_replace", (x) => (cls === "ceneje" ? -x : x) === v) ??
          totalWith((l) => l === "difference" || l === "pairwise_difference", (x) => Math.abs(x) === abs) ??
          prices.find((p) => mentioned.has(p.productId) && p.cents === abs && fits(p)) ??
          null
        );
      case "budget":
        return budgetFact(v) ?? null;
    }
  };

  /** Price or line total `v` of one product. */
  const ownFact = (pid: string, v: number): IdFact | null =>
    prices.find((f) => f.productId === pid && f.cents === v && fits(f)) ??
    totals.find((f) => {
      if (f.label !== "line" || f.cents !== v || !f.ref.startsWith("line:")) return false;
      const rest = f.ref.slice(5);
      return rest === pid || rest.startsWith(`${pid}:`);
    }) ??
    null;
  /**
   * Price or line total of one named product. A group is one mention: an ambiguous mention ("mleko" with two milks in
   * the ledger) is backed only by an amount every product it may name has; a price of product B never backs product A.
   * Products with the very same name (one product in two catalogs) are one candidate: the text cannot tell them apart,
   * so a price of either is true for it. With `totalsToo` also any calculated total.
   */
  const productFact = (groups: readonly ReadonlySet<string>[], v: number, totalsToo: boolean): IdFact | null => {
    for (const g of groups) {
      const byName = new Map<string, string[]>();
      for (const pid of g) {
        const key = (ledger.names.get(pid) ?? pid).toLowerCase();
        byName.set(key, [...(byName.get(key) ?? []), pid]);
      }
      const fs = [...byName.values()].map((same) => same.map((pid) => ownFact(pid, v)).find(Boolean) ?? null);
      if (fs.length && fs.every(Boolean)) return fs[0];
    }
    return totalsToo ? (totalWith((l) => TOTAL_LABELS.has(l), (x) => x === v) ?? null) : null;
  };

  // "carry": the products the previous sentence talked about (a single priced product counts from the start)
  let carry: Set<string> = pricedProducts.size === 1 ? new Set(pricedProducts) : new Set();
  let carryGroups: Set<string>[] = carry.size ? [new Set(carry)] : [];

  for (const sent of splitSentences(text)) {
    const sentence = sent.text.trim();
    const bad = (reason: string) => violations.push({ sentence, reason });
    const folded = fold(sentence);
    const ws = words(sentence);
    const low = foldSameLength(sentence);
    const sentenceSpans = spansOf(low);
    const mentions = narrowByPhrase(narrowByNumber(mentionsOf(sentenceSpans, stems), sentenceSpans, ledger.names), sentenceSpans);
    const sentencePids = unionPids(mentions);
    const sentenceGroups = groupsOf(mentions);
    const body = blankNames(sentence, ledger.names.values());
    const lowBody = foldSameLength(body);
    const bodySpans = spansOf(lowBody);
    const dates = scanDates(body);

    /** "Dodal sem tri mleka" when the receipt added two: a count in a list claim must be the receipt's or the list's. */
    const checkCounts = () => {
      const allowed = (pid: string) => {
        const out = new Set<number>();
        for (const t of touched) if (t.qty !== undefined && t.productIds.includes(pid) && t.from !== pid) out.add(t.qty);
        for (const l of opts.listLines ?? []) if (l.productId === pid) out.add(l.packs);
        return out;
      };
      const inDateSpan = (a: number, b: number) => dates.some((d) => a >= d.start && b <= d.end);
      for (const t of countTokens(body, bodySpans, inDateSpan)) {
        if (t.digits && [...sentencePids].some((p) => words(ledger.names.get(p) ?? "").includes(t.raw))) continue;
        for (const g of countGroups(t, sentenceSpans, mentions)) {
          const sets = [...g].map(allowed).filter((x) => x.size);
          if (sets.length && !sets.some((x) => x.has(t.value))) return bad(`list quantity differs from the receipt: ${t.raw}`);
        }
      }
    };

    for (const phrase of FORBIDDEN) if (folded.includes(phrase)) bad(`unsupported claim: ${phrase}`);
    // ---- claims no tool backs (H-4), per clause, on the text without product names
    const question = sentence.endsWith("?");
    const clauses = clausesOf(lowBody, bodySpans);
    const nameWords = [...(sentencePids.size ? sentencePids : carry)].flatMap((p) => words(ledger.names.get(p) ?? ""));
    const sentenceNoData = noData(bodySpans.map((s) => s.w));
    if (!question) {
      for (const c of clauses) {
        const attr = attributeClaim(c.ws, nameWords);
        if (attr) bad(`unsupported claim: ${attr}`);
        if (!sentenceNoData && storeAbsence(c.ws)) bad("absence in SPAR's range or stores is claimed (only the catalogs are known)");
        // S7F: origin, quality / superiority, stock and store availability: no catalog field states them
        if (!noData(c.ws) && !catalogAbsence(c.ws))
          for (const pc of productClaims(c.ws, nameWords)) {
            if (pc.cls === "stock" && attr) continue;
            if ((pc.cls === "stock" || pc.cls === "store_availability") && sentenceNoData) continue;
            bad(`unsupported ${pc.cls} claim: ${pc.word}`);
          }
      }
      // H-4b: the search found the product in full, the answer says the catalogs do not have it
      const searches = opts.searches ?? [];
      const allFull = searches.length > 0 && searches.every((s) => s.matchQuality === "full" && !s.notInCatalog && s.unsatisfiedTerms.length === 0);
      if (allFull && !sentenceNoData && clauses.some((c) => catalogAbsence(c.ws))) bad("absence is claimed although the search found the product");
    }
    // H-4c: a save is claimed only when it is stated as done, not offered, asked, denied or already true
    let saveClaimed = false;
    for (const c of question ? [] : clauses) {
      const saves = c.ws.some((x) => SAVE_WORDS.some((w) => x.startsWith(w))) || (c.ws.includes("moj") && c.ws.some((x) => x.startsWith("dodal") || x.startsWith("dodan")));
      if (!saves || c.ws.some((x) => NEGATIONS.has(x) || NOT_DONE.has(x))) continue;
      const own = unionPids(mentions.filter((m) => m.start >= c.from && m.end <= c.to));
      const pids = own.size ? own : sentencePids.size ? sentencePids : carry;
      const saved = opts.savedProductIds;
      if (saved && pids.size && [...pids].every((p) => saved.has(p))) continue;
      saveClaimed = true;
    }
    if (saveClaimed) bad("a Moj katalog save is claimed as done");
    if (folded.includes("moj katalog") && ws.some((x) => x.startsWith("dodal") || x.startsWith("dodan"))) {
      // a Moj katalog sentence is not a shopping-list claim
    } else {
      const cs = claimsOf(sentence, low, stems.stems, mentions);
      const support = cs.map((c) => claimSupport(c, touched, opts.listLines));
      // a state the list already shows is not a change: that sentence stays as written
      if (support.some((x) => x !== "list")) claims.push(sentence);
      cs.forEach((c, i) => {
        if (support[i]) return;
        bad(c.kind === "absent" ? `the list still has these products: ${c.word}` : `action claimed without an applied receipt for these products: ${c.word}`);
      });
      if (cs.some((c, i) => support[i] && (c.kind === "action" || c.kind === "present"))) checkCounts();
    }

    // ---- dates (M5): a date and a phase word are bound to the offers of their own clause
    const clausePids = (pos: number): Set<string> => {
      const c = roleClause(low, pos);
      const own = unionPids(mentions.filter((m) => m.start >= c.from && m.end <= c.to));
      return own.size ? own : sentencePids.size ? sentencePids : carry;
    };
    const asOfFacts = dateFacts.filter((f) => f.label === "as_of");
    // R6-10: an offer's validity date is bound like its price. Without a named product only a date no offer owns
    // (as_of, a catalog / archive / basket / recipe window) or a date every dated product of the turn shares stands.
    const offerRefs = new Set([...offersOf.values()].flatMap((os) => [...os]));
    const freeDates = dateFacts.filter((f) => !offerRefs.has(f.ref));
    const datedProducts = [...offersOf.values()].map((os) => [...os].flatMap((o) => datesByRef.get(o) ?? [])).filter((ds) => ds.length);
    const inDate = (n: NumberToken) => dates.some((d) => n.start >= d.start && n.end <= d.end);
    // "do devetega (decembra)": ordinal day words after do/od/dne, or before a month word
    const ordinalDates: { start: number; end: number; day: number; month: number | null; year: null }[] = [];
    bodySpans.forEach((s, k) => {
      const day = ordinalDayValue(s.w);
      if (day === null) return;
      const next = bodySpans[k + 1];
      const month = next && next.start - s.end <= 2 ? monthOf(next.w) : null;
      if (month === null && (day <= 2 || !ORDINAL_DATE_BEFORE.has(bodySpans[k - 1]?.w ?? ""))) return;
      ordinalDates.push({ start: s.start, end: month === null ? s.end : next.end, day, month, year: null });
    });
    for (const d of [...dates, ...ordinalDates]) {
      const offerDates: Extract<IdFact, { kind: "date" }>[] = [];
      for (const pid of clausePids(d.start)) for (const o of offersOf.get(pid) ?? []) offerDates.push(...(datesByRef.get(o) ?? []));
      const pool = offerDates.length ? [...offerDates, ...asOfFacts] : freeDates;
      const sameDay = (m: string, dd: string) => Number(dd) === d.day && (d.month === null || Number(m) === d.month);
      const matches = (f: Extract<IdFact, { kind: "date" }>) => {
        const [y, m, dd] = f.iso.split("-");
        return sameDay(m, dd) && (d.year === null || Number(y) === d.year);
      };
      let hit = pool.find(matches);
      if (!hit && !offerDates.length && datedProducts.length) {
        const shared = datedProducts.map((ds) => ds.find(matches));
        if (shared.every(Boolean)) hit = shared[0];
      }
      const raw = body.slice(d.start, d.end);
      const fromUser = [...ledger.userDates].some((key) => {
        const [m, dd] = key.split("-");
        return sameDay(m, dd);
      });
      if (hit) trace(raw, "date", hit.id, "fact");
      else if (fromUser) trace(raw, "date", null, "user");
      else {
        trace(raw, "date", null, "none");
        bad(
          offerDates.length
            ? `date is not a validity date of this offer: ${raw}`
            : dateFacts.some(matches)
              ? `date not bound to its offer: ${raw}`
              : `date not from a tool: ${raw}`,
        );
      }
    }
    // phase: "trenutno / ta teden / še / že / je v akciji" needs a current offer; "samo še danes", "do konca meseca" its end date
    const windowsOf = (pid: string) => {
      const out: { from: string; to: string }[] = [];
      for (const o of offersOf.get(pid) ?? []) {
        const ds = datesByRef.get(o) ?? [];
        const from = ds.find((x) => x.label === "valid_from")?.iso;
        const to = ds.find((x) => x.label === "valid_to")?.iso;
        if (from && to) out.push({ from, to });
      }
      return out;
    };
    const clauseStarts = [...new Set(bodySpans.map((s) => roleClause(lowBody, s.start).from))];
    const anyCurrentWindow = [...offersOf.keys()].some((pid) => windowsOf(pid).some((w) => printedStatus(w, ledger.asOf) === "current"));
    const nextMonday = addDays(weekEnd(ledger.asOf), 1);
    for (const from of clauseStarts) {
      const { to } = roleClause(lowBody, from);
      const cws = bodySpans.filter((s) => s.start >= from && s.end <= to).map((s) => s.w);
      const hasDate = [...dates, ...ordinalDates].some((d) => d.start >= from && d.end <= to);
      const negated = cws.some((w) => NEGATIONS.has(w));
      const claim = phaseClaim(cws, hasDate);
      const tense = question ? { ended: false, upcoming: null } : tenseClaim(cws, negated);
      const offerClause = offerWord(cws);
      const rel = offerClause || tense.ended || tense.upcoming ? relativeDates(cws, ledger.asOf, countValue) : [];
      const phase = claim.current || claim.endsToday || claim.endsMonth || claim.endsWeek;
      if (!phase && !tense.ended && !tense.upcoming && !rel.length) continue;
      const end = claim.endsToday ? ledger.asOf : claim.endsMonth ? monthEnd(ledger.asOf) : claim.endsWeek ? weekEnd(ledger.asOf) : null;
      // S7F: a product named in this clause with no offer in this turn's tool data is not "currently in promotion"
      const ownMentions = mentions.filter((m) => m.start >= from && m.end <= to);
      if (claim.current && !question)
        for (const m of ownMentions)
          if ([...m.pids].every((p) => !offersOf.has(p))) bad(`offer is described as current but no offer of this product is in this turn's tool data: ${ledger.names.get([...m.pids][0]) ?? ""}`);
      const pids = clausePids(from);
      // S7F: "trenutno je v akciji …" about no product while no offer of the turn is current (and no catalog is named)
      if (claim.current && !question && !pids.size && offerClause && !anyCurrentWindow && !cws.some((w) => CATALOG_STEMS.some((s) => w.startsWith(s))))
        bad("offer is described as current but no current offer is in this turn's tool data");
      for (const pid of pids) {
        const windows = windowsOf(pid);
        if (!windows.length) continue;
        const name = ledger.names.get(pid) ?? pid;
        const status = windows.map((w) => printedStatus(w, ledger.asOf));
        if (phase) {
          if (!status.includes("current")) bad(`offer is described as current but is ${status[0]} on ${ledger.asOf}: ${name}`);
          else if (end && !windows.some((w) => w.to === end)) bad(`the offer does not end on ${end}: ${name}`);
        }
        if (tense.ended && status.includes("current") && !status.includes("expired")) bad(`offer is described as ended but is current on ${ledger.asOf}: ${name}`);
        if (tense.upcoming === "starts" && !status.includes("upcoming")) bad(`offer is described as starting later but is ${status[0]} on ${ledger.asOf}: ${name}`);
        if (tense.upcoming === "next_week" && !windows.some((w) => w.to >= nextMonday)) bad(`offer is described as running next week but ends before ${nextMonday}: ${name}`);
        // S7F: "do nedelje", "jutri se izteče", "še tri dni": the relative date must be this offer's validity date
        for (const r of rel) {
          const ok = windows.some((w) => r.iso.some((d) => (r.role !== "from" && w.to === d) || (r.role !== "to" && w.from === d)));
          if (!ok) bad(`relative date is not a validity date of this offer: ${r.raw}`);
        }
      }
    }

    // ---- numbers (H3)
    const tokens = [...scanNumbers(body).filter((n) => !inDate(n) && !isLetter(body[n.start - 1])), ...scanNumberWords(body)].sort((a, b) => a.start - b.start);
    const kinds = tokens.map(kindOf);
    type Binding = { classes: Set<AmountClass> } | { groups: Set<string>[]; totalsToo: boolean } | null;
    let prevBinding: Binding = null;
    let segStart = 0;
    const sentenceMoney = new Set(tokens.filter((_, i) => kinds[i] === "money").map(moneyCents));
    const marks = cardMarks(bodySpans);
    let prevRole: PriceRole = null;
    tokens.forEach((n, idx) => {
      const kind = kinds[idx];
      misfit = () => null;
      misfitSeen = null;
      const segFrom = segStart;
      const segWords = bodySpans.filter((s) => s.start >= segFrom && s.end <= n.start);
      const seg = classesOfWords(segWords);
      // classes carried by the 1-2 words right after the amount
      const after = bodySpans.filter((s) => s.start >= n.end && s.start < clauseEnd(lowBody, n.end));
      const trailing = classesOfWords(after.slice(0, 2));
      for (const c of trailing.classes) if (TRAILING_CLASSES.has(c)) seg.classes.add(c);
      if (kind === "money" || kind === "percent" || kind === "bare") segStart = n.end;

      if (kind === "percent") {
        const id = percentIds.get(n.value);
        if (nameNumbers.has(n.value)) trace(n.raw, "percent", null, "name");
        else if (ledger.userPercents.has(n.value)) trace(n.raw, "percent", null, "user");
        else if (id) {
          // S7F action attribution: a discount is bound to the products of its clause (else sentence / previous one)
          // bound strictly to products of the clause or the sentence; the previous sentence's products only when they have a discount
          const c = roleClause(low, n.start);
          const named = unionPids(mentions.filter((m) => m.start >= c.from && m.end <= c.to));
          const pids = named.size ? named : sentencePids;
          const own = percentsOf(pids.size ? pids : carry);
          const free = pids.size ? false : own.none;
          if (own.ids.has(n.value) || own.derived.has(n.value) || free) trace(n.raw, "percent", own.ids.get(n.value) ?? id, "fact");
          else {
            trace(n.raw, "percent", null, "none");
            bad(`percentage belongs to another product: ${n.raw}`);
          }
        } else if (percentsOf(clausePids(n.start)).derived.has(n.value)) trace(n.raw, "percent", null, "fact");
        else {
          trace(n.raw, "percent", null, "none");
          bad(`percentage not from a tool: ${n.raw}`);
        }
        return;
      }
      if (kind === "quantity") {
        const id = quantityIds.get(n.value);
        if (id) trace(n.raw, "quantity", id, "fact");
        else if (nameNumbers.has(n.value)) trace(n.raw, "quantity", null, "name");
        else if (ledger.userNumbers.has(n.value)) trace(n.raw, "quantity", null, "user");
        else {
          trace(n.raw, "quantity", null, "none");
          bad(`quantity not from a tool: ${n.raw} ${n.unit}`.trim());
        }
        return;
      }
      const direct = [...seg.classes].filter((c) => c !== "budget");
      if (kind === "bare") {
        if (!direct.length) return trace(n.raw, "number", null, "bare");
        const f = direct.map((c) => classFact(c, n.value * 100, sentencePids)).find(Boolean) ?? null;
        const q = quantityIds.get(n.value);
        if (f) trace(n.raw, "number", f.id, "fact");
        else if (q) trace(n.raw, "number", q, "fact");
        else {
          trace(n.raw, "number", null, "none");
          bad(`aggregate amount is not a calculated result: ${n.raw}`);
        }
        return;
      }
      if (kind === "number") return trace(n.raw, "number", null, "bare");

      // money
      const c = moneyCents(n);
      const v = n.negative ? -c : c;
      const accept = (f: IdFact | null, b: Binding) => {
        if (!f) return false;
        trace(n.raw, "money", f.id, "fact");
        prevBinding = b;
        return true;
      };
      const fail = (generic: string) => bad(misfitSeen ? `${misfitSeen}: ${n.raw}` : generic);

      // what the sentence says this amount is: regular or promotional, with or without the card
      const rc = roleClause(lowBody, n.start);
      const roleFrom = Math.max(rc.from, segFrom);
      const roleWords = bodySpans.filter((s) => s.start >= roleFrom && s.end <= n.start);
      const clauseWords = bodySpans.filter((s) => s.start >= rc.from && s.end <= rc.to);
      let role = roleBefore(roleWords) ?? roleAfter(bodySpans.filter((s) => s.start >= n.end && s.end <= rc.to));
      if (!role) {
        // "…, kar je akcijska cena": the clause after the amount names it
        const nextClause = bodySpans.filter((s) => s.start > rc.to);
        if (nextClause[0]?.w === "kar") {
          const kc = roleClause(lowBody, nextClause[0].start);
          const kw = bodySpans.filter((s) => s.start >= kc.from && s.end <= kc.to);
          for (let k = 0; k < kw.length && !role; k++) role = roleWord(kw, k);
        }
      }
      // "Papir je zdaj 3,49 €, Ariel pa 18,99 €": the "pa" clause keeps the role of the amount before
      if (!role && prevRole && clauseWords.some((s) => s.w === "pa")) role = prevRole;
      prevRole = role;
      const mark = nearestMark(marks, n.start, rc.from, rc.to);
      misfit = (f) => {
        if (f.kind === "price") {
          const card = opts.cardOffers?.has(f.offerId) ?? false;
          if (f.label === "regular") {
            if (role === "promo") return "the regular price is stated as the promotional price";
            if (!role && card && mark === "with") return "the regular price is stated as the card price";
            if (!role && !sentenceMoney.has(offerPrice.get(f.offerId) ?? -1)) return "the regular price is stated as the current price";
          }
          if (f.label === "price") {
            if (role === "regular" && offerHasRegular.has(f.offerId)) return "the promotional price is stated as the regular price";
            if (card && mark === "without") return "the card price is stated as the price without the card";
            if (card && !mark && !answerNamesCard && opts.spPlus !== true) return "the card price is stated without the SPAR plus condition";
          }
          return null;
        }
        if (f.kind !== "total") return null;
        if (f.label === "total_with_card" && mark === "without") return "the card total is stated as the total without the card";
        if (f.label === "total_without_card" && mark === "with") return "the total without the card is stated as the card total";
        if (f.label === "total" && mark) {
          const same = mark === "with" ? "total_with_card" : "total_without_card";
          const other = mark === "with" ? "total_without_card" : "total_with_card";
          if (totals.some((t) => t.label === other && t.cents === f.cents) && !totals.some((t) => t.label === same && t.cents === f.cents))
            return `the total is stated ${mark} the card but is the other one`;
        }
        if (f.label === "regular_total" && role !== "regular") return "the total at regular prices is stated as the total to pay";
        if ((f.label === "total" || f.label === "total_with_card" || f.label === "total_without_card") && role === "regular")
          return "the total to pay is stated as the total at regular prices";
        return null;
      };

      // "0,99 € + 2,29 € = 3,28 €": a summand is a price, the amount after "=" the total
      const charBefore = () => {
        let k = n.start - 1;
        while (k >= 0 && (body[k] === " " || body[k] === "€")) k--;
        return body[k] ?? "";
      };
      const charAfter = () => {
        let k = n.end;
        while (k < body.length && (body[k] === " " || body[k] === "€")) k++;
        return body[k] ?? "";
      };
      const cb = charBefore();
      const ca = charAfter();
      if (cb === "=") {
        seg.classes.add("total");
        seg.at.set("total", n.start);
      }
      const summand = cb === "+" || ca === "+" || ca === "=";
      // "0,76 € več, kot imaš", "… premalo": the amount over the budget
      const afterWords = bodySpans.filter((s) => s.start >= n.end).slice(0, 6);
      if (afterWords[0]?.w === "vec" || afterWords[0]?.w === "prevec" || afterWords.slice(0, 3).some((s) => s.w.startsWith("premal"))) {
        const k = afterWords.findIndex((s) => s.w === "kot");
        const target = afterWords[k + 1]?.w ?? "";
        if ((k > 0 && k <= 4 && ["imas", "imate", "imam", "imava"].includes(target)) || target.startsWith("proracun") || afterWords.slice(0, 3).some((s) => s.w.startsWith("premal")))
          seg.classes.add("over");
      }
      const prevWord = segWords[segWords.length - 1]?.w ?? "";
      const asBudget = () => {
        const f = budgetFact(v);
        if (f) trace(n.raw, "money", f.id, "fact");
        else trace(n.raw, "money", null, "user");
        // "presega proračun 20,00 € za 3,00 €": the next amount keeps the aggregate meaning of this segment
        prevBinding = direct.length ? { classes: new Set(direct) } : null;
      };
      if ((["od", "iz", "z"].includes(prevWord) || seg.classes.has("budget")) && (budgetFact(v) || ledger.userCents.has(v))) return asBudget();
      // the user's own amount in a budget comparison: "5 € ti ne zadošča", "po 5,49 €, ne po 4,99 €"
      if (ledger.userCents.has(v)) {
        const cw = clauseWords.map((s) => s.w);
        const enough = cw.some((w) => w.startsWith("zados") || w === "dovolj" || w.startsWith("premal") || w === "imas" || w === "imate" || w === "imam");
        const notThat = prevWord === "ne" || (segWords[segWords.length - 2]?.w === "ne" && (prevWord === "po" || prevWord === "za"));
        if (enough || notThat) {
          trace(n.raw, "money", null, "user");
          prevBinding = null;
          return;
        }
      }
      if (summand) {
        const groups = sentencePids.size ? sentenceGroups : carryGroups;
        if (accept(productFact(groups, v, false), { groups, totalsToo: true })) return;
        trace(n.raw, "money", null, "none");
        fail(`amount is not a price of these products: ${n.raw}`);
        prevBinding = { groups, totalsToo: true };
        return;
      }
      const direct2 = [...seg.classes].filter((cl) => cl !== "budget");

      // an aggregate word, unless a product is named after it ("skupaj za mleko 2,49 €" binds to the product)
      const lastMentionInSeg = Math.max(-1, ...mentions.filter((m) => m.start >= segFrom && m.start < n.start).map((m) => m.start));
      const totalAfterMention = (cl: AmountClass) => (cl === "total" || cl === "weak_total") && lastMentionInSeg > (seg.at.get(cl) ?? -1);
      const strict = direct2.filter((cl) => !totalAfterMention(cl));
      const softTotal = direct2.some(totalAfterMention);
      if (strict.length) {
        for (const cl of strict) if (accept(classFact(cl, v, sentencePids), { classes: new Set(strict) })) return;
        trace(n.raw, "money", null, "none");
        if (strict.includes("remaining") && v < 0) bad(`a negative remainder needs over-budget wording: ${n.raw}`);
        else if (strict.includes("remaining") && totalWith((l) => l === "remaining_budget", (x) => x === -v)) bad(`the budget is exceeded, nothing remains: ${n.raw}`);
        else fail(`amount is not the calculated ${strict.join("/")}: ${n.raw}`);
        prevBinding = { classes: new Set(strict) };
        return;
      }

      // bind to products
      const cs = clauseStart(low, n.start);
      const clauseMentions = mentions.filter((m) => m.start >= cs && m.end <= n.start);
      const ce = clauseEnd(low, n.end);
      const nextTok = tokens[idx + 1];
      const afterMentions = mentions.filter((m) => m.start >= n.end && m.end <= Math.min(ce, nextTok ? nextTok.start : ce));
      const hasPriceWord = segWords.some((s) => PRICE_WORDS.some((p) => s.w.startsWith(p))) || bodySpans.filter((s) => s.start >= cs && s.end <= n.start).some((s) => PRICE_WORDS.some((p) => s.w.startsWith(p)));
      let binding: Binding = null;
      // a calculated total backs the amount only when the clause names two or more products, or says "skupaj" after
      // the product; one product named by a shared word ("mleko" with two milks) is not two products
      const named = (ms: readonly Mention[]): Binding => {
        const groups = groupsOf(ms);
        return { groups, totalsToo: groups.length >= 2 || softTotal };
      };
      if (clauseMentions.length) binding = named(clauseMentions);
      else if (afterMentions.length) binding = named(afterMentions);
      else if (hasPriceWord) {
        const before = mentions.filter((m) => m.end <= n.start);
        binding = before.length ? named(before) : carry.size ? { groups: carryGroups, totalsToo: true } : null;
      } else if (prevBinding) {
        binding = "classes" in prevBinding ? prevBinding : { groups: prevBinding.groups, totalsToo: true };
      } else if (sentencePids.size) binding = { groups: sentenceGroups, totalsToo: true };
      else if (carry.size) binding = { groups: carryGroups, totalsToo: true };

      if (binding && "classes" in binding) {
        for (const cl of binding.classes) if (accept(classFact(cl, v, sentencePids), binding)) return;
        trace(n.raw, "money", null, "none");
        fail(`amount is not the calculated ${[...binding.classes].join("/")}: ${n.raw}`);
        return;
      }
      if (binding) {
        if (accept(productFact(binding.groups, v, binding.totalsToo), binding)) return;
        trace(n.raw, "money", null, "none");
        const elsewhere = prices.some((p) => p.cents === c) || totals.some((t) => Math.abs(t.cents) === c);
        fail(elsewhere ? `amount belongs to another product or result: ${n.raw}` : `amount not from a tool: ${n.raw}`);
        prevBinding = binding;
        return;
      }
      const anyTotal =
        totalWith((l) => TOTAL_LABELS.has(l) || l === "remaining_budget" || l === "cost_per_person" || l === "budget", (x) => x === v) ??
        totalWith((l) => l === "savings" || l === "difference" || l === "pairwise_difference" || l === "delta_if_replace", (x) => Math.abs(x) === c);
      if (accept(anyTotal ?? null, null)) return;
      trace(n.raw, "money", null, "none");
      fail(prices.some((p) => p.cents === c) ? `price not bound to a product: ${n.raw}` : `amount not from a tool: ${n.raw}`);
    });

    if (sentencePids.size) {
      carry = sentencePids;
      carryGroups = groupsOf(mentions);
    }
  }
  return { violations, amounts, factIds: [...used], claims };
}

/** Removes the sentences that carry a violation (the rest of the answer stays). */
export function dropViolatingSentences(text: string, violations: readonly Violation[]): string {
  return dropSentences(text, violations.map((v) => v.sentence));
}

/** Removes the given sentences (trimmed text match). */
export function dropSentences(text: string, sentences: readonly string[]): string {
  const bad = new Set(sentences);
  return splitSentences(text)
    .filter((s) => !bad.has(s.text.trim()))
    .map((s) => s.text)
    .join("")
    .trim();
}
