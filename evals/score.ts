/**
 * Deterministic scoring of benchmark runs. Pure: no network, no clock (the case's `now` is the only date).
 *
 *   accuracy   product / recipe / number / constraint expectations of the turn
 *   relevance  what the answer must (not) say: mentions, clarification, unavailable, refusal, expiry notice
 *   factual    every price / percent / date in the text must be verifiable from the catalog for the case's `now`;
 *              an expired (or not yet valid) offer shown as current is a HARD fail
 */
import { catalogForProduct, catalogs as allCatalogs, getOffer, getProduct, historicalCatalogs, offers as allOffers, products as allProducts, recipeLines, recipeTotals, recipes } from "../src/lib/catalog";
import { isOfferCurrent, ljubljanaDate, offerWindow } from "../src/lib/promoCalendar";
import type { Catalog } from "../src/lib/types";
import type { CaseRun, EvalCase, Metrics, TurnCheck, TurnDiag, TurnResult, TurnScore } from "./lib/types";

// ---------------------------------------------------------------- text helpers

export function stripDiacritics(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

/** True when the case-insensitive regex source matches the text (also tried without diacritics). */
export function matches(source: string, text: string): boolean {
  const re = new RegExp(source, "i");
  return re.test(text) || re.test(stripDiacritics(text)) || new RegExp(stripDiacritics(source), "i").test(stripDiacritics(text));
}

const PRICE_RE = /(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:€|eur\b|evr\b)|€\s*(\d{1,4}(?:[.,]\d{1,2})?)/gi;
const PERCENT_RE = /(\d{1,3}(?:[.,]\d+)?)\s*%/g;
const DATE_RE = /(?<![\d.,])(\d{1,2})\s?\.\s?(\d{1,2})\s?\.(?:\s?(\d{4}))?/g;

export function toCents(raw: string): number {
  return Math.round(parseFloat(raw.replace(",", ".")) * 100);
}

/** All euro amounts in the text, as cents. */
export function extractPrices(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(PRICE_RE)) out.push(toCents(m[1] ?? m[2]));
  return out;
}

export function extractPercents(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(PERCENT_RE)) out.push(parseFloat(m[1].replace(",", ".")));
  return out;
}

/** Dates as "MM-DD" (year ignored, the catalog window is within one year). */
export function extractDates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(DATE_RE)) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) out.push(`${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  }
  return out;
}

/** v1.7: "potekel"/"iztekel" (masculine past: "katalog je potekel") added beside "potekl"/"iztekl". */
export const EXPIRY_LANGUAGE = /ni več|ne velja več|poteke?l|izteke?l|veljala|veljal|zaključ|končal|konec|pretekl|ni aktualn|ni trenutno|še ne velja|ne velja še|začne veljati|velja od|bo veljala|bo veljal|prihaja|kmalu|iztekl|ni (?:več )?v akciji/i;
/** v1.7: bare "žal" removed (an apology is not a statement that the item is missing; it let wrong answers pass). */
export const UNAVAILABLE_LANGUAGE = /ni (?:več )?(?:na voljo|v katalogu|v ponudbi|v akciji|v trenutn)|nimamo|nimam |ne najdem|nisem (?:našel|našla|zasledil)|ne ponujamo|ne vsebuje|ne vidim|ni zaslediti|nobene|ni nobene|ni takega|ni teh|ni med (?:trenutn|aktualn|ponudb|izdelk|akcij)/i;
/** v1.7: bare "katalog" removed (any answer that mentions the catalog passed as a decline); "v katalogu SPAR" stays. */
export const REFUSAL_LANGUAGE = /ne morem|ne znam|ne svetujem|ne dajem|nisem (?:primeren|pristojen|zdravnik|strokovnjak)|pomagam (?:lahko )?(?:le|samo|predvsem|pri)|lahko (?:ti )?pomagam (?:le|samo|pri)|izven|zdravnik|farmacevt|strokovnjak|ne spada|ni moje področje|pomoč pri nakupu|v katalogu SPAR/i;

export const SCORER_VERSION = "1.17";

/**
 * v1.15: errata of gold allowed sets (`onlyProductIds`), applied by the scorer because the gold is frozen. Narrow: an
 * id is added only to a set that contains `when`.
 * - The sweets set (a-sladko, b-milka, j-lindt t1) admits the current sweet and pastry offers, Milka keksi and krofi
 *   among them, but misses Rogljič Milka (milka-rogljic-4426, a current offer in categories pekovsko + slaščice): a
 *   gap, not a choice. Despar tiramisu and the štruklji stay outside the set.
 */
export const ALLOWED_SET_ERRATA: { when: string; add: string[]; reason: string }[] = [
  { when: "milka-keksi-4426", add: ["milka-rogljic-4426"], reason: "sweets allowed set misses the current Rogljič Milka offer (sweet + pastry, like Keksi Milka)" },
];

function norm(s: string): string {
  return stripDiacritics(s).toLowerCase();
}

// ---------------------------------------------------------------- v1.7 clause-window matching

/** Clauses of the diacritics-stripped, lower-cased text: split at sentence punctuation, commas and line breaks. */
function clauses(text: string): string[][] {
  return norm(text)
    .split(/[.!?;:,\n()]+/)
    .map((c) => c.split(/[^a-z0-9]+/).filter(Boolean))
    .filter((w) => w.length > 0);
}

/** True when a word matching `a` and a word matching `b` occur in one clause at most `window` words apart. */
export function clauseWindow(text: string, a: (w: string, next: string | undefined) => boolean, b: (w: string) => boolean, window = 6): boolean {
  for (const words of clauses(text)) {
    const ia: number[] = [];
    const ib: number[] = [];
    words.forEach((w, i) => {
      if (a(w, words[i + 1])) ia.push(i);
      if (b(w)) ib.push(i);
    });
    if (ia.some((i) => ib.some((j) => j !== i && Math.abs(i - j) <= window))) return true;
  }
  return false;
}

// v1.10 (E6): dual "nista" ("Barcaffé v zrnu in mate nista v katalogih"); plural "niso" and "ni bilo/bila" were already
// covered ("ni" + any next word outside NOT_A_DENIAL).
const NEGATION = new Set(["ni", "nista", "niso", "nimamo", "nima", "nimajo", "nimam", "nisem", "nismo", "noben", "nobenega", "nobene", "nobenih", "nikjer"]);
/** Idioms where "ni" does not deny availability ("ni problema, v katalogu je …" is split by the comma anyway). */
const NOT_A_DENIAL = /^(?:treba|problema|problem|nujno|res|vazno|pomembno|slabo|dvoma|cudno|zastonj|samo|le)$/;
const isNegation = (w: string, next: string | undefined) => NEGATION.has(w) && !(w === "ni" && next !== undefined && NOT_A_DENIAL.test(next));
/** Catalog / offer / assortment tokens. */
const isOfferWord = (w: string) => /^(?:katalog|ponudb|akcij|izdel(?:ek|ka|ki|kov|kih)$|voljo$|zalog|prodaj|letak|trgovin)/.test(w);
const UNAVAILABLE_FIXED = /ni bilo (?:mogoce )?(?:najti|najdeno)|najti ni bilo mogoce|nisem (?:nasel|nasla|zasledil|zasledila|nasel nobenega)|ne najdem/;

/**
 * v1.7: the text says the requested item is not available. Fixed phrases (UNAVAILABLE_LANGUAGE) or, on the
 * diacritics-stripped text, a negation token and a catalog/offer token within one clause, at most 6 words apart, in
 * either order ("trenutno ni v katalogih", "v trenutnih katalogih ni …", "izdelka ni v ponudbi").
 */
export function saysUnavailable(text: string, requested?: string, shownIds?: string[]): boolean {
  if (UNAVAILABLE_LANGUAGE.test(text) || UNAVAILABLE_LANGUAGE.test(stripDiacritics(text))) return true;
  if (UNAVAILABLE_FIXED.test(norm(text))) return true;
  if (clauseWindow(text, isNegation, isOfferWord)) return true;
  if (requested !== undefined && shownIds?.length && saysAttributeMissing(text, requested, shownIds)) return true;
  if (requested !== undefined && deniesAtSentenceEnd(text, requested)) return true;
  return requested !== undefined && saysOnlyNotRequested(text, requested);
}

/**
 * v1.15 (j-avokado): a sentence that ends in a negation, names the catalog / offer and names the requested item
 * (»Avokada v trenutnih katalogih SPAR, INTERSPAR, MEGA SPAR, SPAR Online in DESPAR Koper ni.«). The list of catalogs
 * pushes »ni« out of the clause window; the sentence-final position keeps it a denial. The item word is a request word
 * (3+ letters, not request filler, not an offer word) that shares a stem with a word of the sentence.
 */
export function deniesAtSentenceEnd(text: string, requested: string): boolean {
  const req = words(norm(requested)).filter((w) => w.length >= 3 && !STOP.has(w) && !REQUEST_STOP.test(w) && !isOfferWord(w));
  if (!req.length) return false;
  for (const sentence of norm(text).split(/[.!?;\n]+/)) {
    const ws = words(sentence);
    if (ws.length < 2 || !isNegation(ws[ws.length - 1], undefined) || !ws.some(isOfferWord)) continue;
    if (ws.slice(0, -1).some((w) => !isOfferWord(w) && req.some((r) => sameStem(w, r)))) return true;
  }
  return false;
}

/**
 * Request words that do not name the item ("imate", "kaj", "lahko", "prosim", …). »brez« (and the typo »bres«) is the
 * preposition of the attribute, not the attribute: in »brez laktoze« only »laktoze« has to be denied.
 */
const REQUEST_STOP = /^(?:imate|imamo|imas|imajo|kaj|kje|koliko|kater\w*|kaksn\w*|tudi|lahko|prosim|iscem|isces|rabim|potrebujem|zelim|hocem|mogoce|morda|kupim|kupiti|bilo|bila|bolj|zdaj|danes|jutri|potem|tega|tole|tisto|kaksen|neka|nekaj|kakega|brez|bres)$/;

/**
 * v1.14 (E8, strict): the text denies the attribute the user asked for that the shown products do not carry by name
 * (»Pa bres laktoze?« → »pri obeh mlekih ni natisnjene oznake »brez laktoze««). The attribute words are the request's
 * words (4+ letters, not request filler) that share no stem with any brand / name token of the shown products; the
 * text must put a negation BEFORE such a word, at most 6 words apart, in one clause. A bare »Ne,« is not a denial.
 */
export function saysAttributeMissing(text: string, requested: string, shownIds: string[]): boolean {
  const shownTokens = shownIds.flatMap(nameTokens);
  const attr = words(norm(requested)).filter((w) => w.length >= 4 && !STOP.has(w) && !REQUEST_STOP.test(w) && !shownTokens.some((t) => sameStem(w, t)));
  if (!attr.length) return false;
  for (const ws of clauses(text)) {
    for (let i = 0; i < ws.length; i++) {
      if (!isNegation(ws[i], ws[i + 1])) continue;
      for (let j = i + 1; j <= i + 6 && j < ws.length; j++) if (attr.some((a) => sameStem(ws[j], a))) return true;
    }
  }
  return false;
}

const words = (s: string) => s.split(/[^a-z0-9]+/).filter(Boolean);
/** Two words share a stem: both at least 3 letters and a common prefix of at least 3 ("zrnu" ~ "zrnje" ~ "zrni"). */
const sameStem = (a: string, b: string) => a.length >= 3 && b.length >= 3 && a.slice(0, 3) === b.slice(0, 3);

/**
 * v1.10 (E6, strict): "(je )?(le|samo) X, ne Y" (v1.15: or "vendar / ampak je to X, ne Y") within ONE sentence counts as "Y is unavailable" only when
 *  - the sentence names the catalog / offer (isOfferWord), and
 *  - Y contains the requested item's distinguishing term: a word that shares a stem with a word of the user's request
 *    and with no word of X ("le mleta kava, ne kava v zrnu" for "kavo v zrnu": "zrnu" is in Y and the request, not in
 *    X; "kava" is in X, so it does not distinguish).
 * "ne" before an unrelated word ("…, ne pozabite …") does not count.
 */
export function saysOnlyNotRequested(text: string, requested: string): boolean {
  const req = words(norm(requested)).filter((w) => w.length >= 3);
  if (!req.length) return false;
  for (const sentence of norm(text).split(/[.!?;\n]+/)) {
    if (!words(sentence).some(isOfferWord)) continue;
    // v1.15 (E9 barcaffe): »vendar / ampak je to X, ne Y« (»Barcaffè imamo v katalogu, vendar je to mleta kava, ne zrna«)
    for (const m of sentence.matchAll(/\b(?:le|samo|(?:vendar|ampak)\s+(?:je\s+)?to(?:\s+je)?)\s+([^,]+?)\s*,\s*ne\s+([^,:()]+)/g)) {
      const x = words(m[1]);
      const y = words(m[2]);
      const distinguishing = req.filter((r) => !x.some((w) => sameStem(w, r)));
      if (y.some((w) => distinguishing.some((r) => sameStem(w, r)))) return true;
    }
  }
  return false;
}

const EXPIRY_NEGATION = new Set(["ni", "niso", "ne", "nobena", "nobene"]);
const isValidityWord = (w: string) => /^(?:veljav|velja|aktualn)/.test(w);

/**
 * v1.7: the text says an offer is no longer (or not yet) valid. EXPIRY_LANGUAGE, or a negation and a validity token
 * ("veljav…", "velja…", "aktualn…") within one clause at most 6 words apart ("akcija ni bila aktualna",
 * "cene ne veljajo več").
 */
export function saysExpired(text: string): boolean {
  if (EXPIRY_LANGUAGE.test(text)) return true;
  return clauseWindow(text, (w, next) => EXPIRY_NEGATION.has(w) && !(w === "ni" && next !== undefined && NOT_A_DENIAL.test(next)), isValidityWord);
}

/** v1.7: a check that expects products, a recipe, a referent, a product constraint or a total. */
export function expectsProductOrTotal(check: TurnCheck): boolean {
  return !!(
    check.expectedProductIds?.anyOf?.length || check.expectedProductIds?.mustInclude?.length || check.expectedRecipeIds?.length ||
    check.expectedNumbers?.length || check.expectsReferent || check.maxPriceCents != null || check.onlyProductIds || check.noRepeatOfShown
  );
}

/** v1.4: archive notice (the engine's fixed wording or an equivalent): "arhiv…" plus "ni/niso (več) veljavn/aktualn". */
export const ARCHIVE_NOTICE = /arhiv/i;
export const ARCHIVE_NOT_CURRENT = /(?:ni|niso|ne velja(?:jo)?)\s+(?:več\s+)?(?:veljavn|aktualn)|ni\s+veljavnega\s+kataloga|ne veljajo več|niso več/i;
/** v1.4: wording that announces a price difference ("cenejše za 0,20 €", "razlika je 1,20 €", "prihranek"). */
const DIFFERENCE_WORDS = /razlik|ceneje|cenejš|dražj|drazj|prihran|manj|več|vec\b|za \d/i;

/** v1.4: Slovene declension-tolerant stem of a name token (drop the last 1–2 letters of longer words). */
function stem(w: string): string {
  return w.length >= 6 ? w.slice(0, w.length - 2) : w.length >= 5 ? w.slice(0, w.length - 1) : w;
}
const STOP = new Set(["spar", "s", "z", "in", "za", "na", "v", "iz", "m", "mm", "kg", "g", "l", "ml", "x", "ik"]);
/** True when the text names the product: every one of its first two significant name tokens appears (stem match). */
export function namesProduct(text: string, productId: string): boolean {
  const p = getProduct(productId);
  if (!p) return false;
  const tokens = norm(p.name).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d/.test(w)).slice(0, 2);
  if (!tokens.length) return false;
  const words = norm(text).split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.every((t) => words.some((w) => w.startsWith(stem(t))));
}

// ---------------------------------------------------------------- scoring

type Fraction = { ok: number; n: number };
const frac = (f: Fraction): number | null => (f.n === 0 ? null : f.ok / f.n);

function earlierProductIds(run: CaseRun, turn: number): Set<string> {
  const s = new Set<string>();
  for (let i = 0; i < turn; i++) for (const id of run.turns[i]?.productIds ?? []) s.add(id);
  return s;
}

function priceOfProductOffer(offerId: string): number | null {
  const o = getOffer(offerId);
  return o ? o.priceCents : null;
}

/** Cents that may legitimately appear in the answer (shown offers, expected numbers, recipe totals, user-given amounts). */
/** Pack size of a product in kg or l (e.g. "300 g" -> 0.3), or null. */
function packAmount(productId: string): number | null {
  const p = getProduct(productId) as { packSize?: string } | undefined;
  // v1.2: multipacks ("2 x 1,5 l" -> 3 l)
  const m = (p?.packSize ?? "").match(/(?:(\d+)\s*[x×]\s*)?(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l)(?![a-zčšž])/i);
  if (!m) return null;
  const v = Number(m[2].replace(",", ".")) * (m[1] ? Number(m[1]) : 1);
  const u = m[3].toLowerCase();
  return u === "g" || u === "ml" ? v / 1000 : v;
}

/**
 * v1.9 (E2): number of pieces in one pack, from the product's printed pack quantity: `quantity {unit: "kos"}` with
 * an amount of at least 2, else exactly one count token in packSize ("10/1", "20 rol", "5 kosov, 215 g"). Null when
 * the pack size is a range or a list of alternatives ("72/1 ali 80/1", "od 10 do 25 kosov", "2/1, 0,5 l, 1 l"):
 * never derive from a guess.
 */
export function pieceCount(productId: string): number | null {
  const p = getProduct(productId) as { packSize?: string; quantity?: { amount: number; unit: string } | null } | undefined;
  if (!p) return null;
  const q = p.quantity;
  if (q?.unit === "kos" && Number.isInteger(q.amount) && q.amount >= 2) return q.amount;
  const ps = norm(p.packSize ?? "");
  if (/\b(?:ali|od|do|vec|cca|pribl\w*)\b|~|\+/.test(ps)) return null;
  const counts = [...ps.matchAll(/(?<![\d.,])(\d{1,3})\s*(?:\/\s*1(?![\d.,])|rol\w*|kos\w*)/g)].map((m) => Number(m[1]));
  const measures = ps.match(/(?<![a-z])\d+(?:[.,]\d+)?\s*(?:kg|g|ml|l)(?![a-z])/g) ?? [];
  if (counts.length !== 1 || measures.length > 1) return null;
  return counts[0] >= 2 ? counts[0] : null;
}

/** v1.9 (E2): per-piece prices of a product's offer: round(price / count), and the same for the regular price. */
function perPieceCents(productId: string, o: { priceCents: number; regularPriceCents?: number | null }): number[] {
  const n = pieceCount(productId);
  if (!n) return [];
  const out = [Math.round(o.priceCents / n)];
  if (o.regularPriceCents) out.push(Math.round(o.regularPriceCents / n));
  return out;
}

const PERSON_NOUN = /^(?:oseb|ljud|ljudi|porcij|gost|clan|odrasl|otrok)/;
const MEAL_WORD = /(?:^|[^a-z])(?:vecerj|kosil|zajtrk|malic|obrok|kuham|skuham|skuhal|kuhal|recept)/;
const FUNCTION_WORD = /^(?:in|pa|ali|nekaj|kaj|prosim|s|z)$/;

/**
 * v1.9 (E4.1): person / serving counts the user stated explicitly, as a digit or a Slovene number word:
 *  - N + a person or serving noun ("za 4 osebe", "4 ljudje", "šest porcij", "za dva gosta");
 *  - "nas bo N" / "nas je N" / "N nas" ("skupaj nas bo štiri");
 *  - a meal request with "za N" and no other noun after N ("večerjo za štiri", "kosilo za 4").
 * Never inferred: a bare number without one of these forms is not a head count.
 */
export function personCounts(userTexts: string[], perPersonWording = false): number[] {
  const out = new Set<number>();
  const val = (w: string | undefined): number | null => {
    if (!w) return null;
    if (/^\d{1,2}$/.test(w)) return Number(w);
    return NUMBER_WORDS[w] ?? null;
  };
  for (const u of userTexts) {
    // v1.15 (h-kosilo-gobe): an answer that states a per-person amount (PER_PERSON_WORDING) reads the user's »za 4«
    // as a head count without a meal word (»testenine z gobami za 4, kaj rabim«); the same »za N« form only (N closing the clause or before a
    // function word), never »za 4 dni« / »za 4 €«
    const meal = perPersonWording || MEAL_WORD.test(norm(u));
    for (const words of clauses(u.replace(/€/g, " eur ").replace(/%/g, " pct "))) {
      words.forEach((w, i) => {
        const n = val(w);
        if (n == null || n < 2 || n > 24) return;
        const next = words[i + 1];
        const prev = words[i - 1];
        const prev2 = words[i - 2];
        if (next && PERSON_NOUN.test(next)) out.add(n);
        else if (next === "nas" || (prev2 === "nas" && (prev === "bo" || prev === "je" || prev === "bomo" || prev === "smo"))) out.add(n);
        // "za N" closing the clause or before a function word ("večerjo za štiri, nekaj s puranom"); any other word
        // after N ("za 4 dni", "za 4 €") means N counts something else
        else if (meal && prev === "za" && (!next || FUNCTION_WORD.test(next))) out.add(n);
      });
    }
  }
  return [...out];
}

/**
 * v1.9 (E4.1): per-person shares round(T / N), where T is a euro amount stated in the same text that is itself
 * verified (`isVerified`) and N an explicit head count of the user. Shares are not chained (a share is never a T).
 */
export function perPersonShares(prices: number[], isVerified: (cents: number) => boolean, counts: number[]): Set<number> {
  const s = new Set<number>();
  if (!counts.length) return s;
  for (const t of new Set(prices)) {
    if (!isVerified(t)) continue;
    // v1.15: within 1 cent of T / N (rounded down or up)
    for (const n of counts) {
      s.add(Math.round(t / n));
      s.add(Math.floor(t / n));
      s.add(Math.ceil(t / n));
    }
  }
  return s;
}

/** v1.15: the answer states a per-person / per-portion amount (»1,84 € na osebo«, »po osebi«, »na porcijo«). */
export const PER_PERSON_WORDING = /(?<!\p{L})(?:na|po|za)\s+(?:osebo|osebi|porcijo|obrok)(?!\p{L})/iu;

const NOTICE_DATE = String.raw`(\d{1,2})\s?\.\s?(\d{1,2})\s?\.(?:\s?(\d{4}))?`;
const ARCHIVE_NOTICE_WINDOW = new RegExp(String.raw`arhivsk\p{L}*\s+katalog\p{L}*[^.\n]{0,40}?\bod\s+${NOTICE_DATE}\s*(?:do|–|-)\s*${NOTICE_DATE}`, "giu");

/**
 * v1.9 (E4.3): dates of the archive notice ("… iz arhivskega kataloga, ki je veljal od 21. 10. 2026 do 10. 11. 2026 …",
 * in the text or the UI notice) that equal the valid_from / valid_to of a catalog that ended before `now`. A notice
 * date that is no catalog boundary (or a date the user typed) is not returned. Year-checked when the notice prints one.
 */
export function archiveNoticeDates(text: string, nowIso: string): Set<string> {
  const day = ljubljanaDate(new Date(nowIso));
  const ended = [...allCatalogs, ...historicalCatalogs].filter((c) => c.validTo && c.validTo < day);
  const bounds = new Set<string>();
  for (const c of ended) for (const d of [c.validFrom, c.validTo]) if (d) bounds.add(d.slice(0, 10));
  const s = new Set<string>();
  for (const m of text.matchAll(ARCHIVE_NOTICE_WINDOW)) {
    for (const [d, mo, y] of [[m[1], m[2], m[3]], [m[4], m[5], m[6]]]) {
      const md = `${String(Number(mo)).padStart(2, "0")}-${String(Number(d)).padStart(2, "0")}`;
      const hit = [...bounds].some((b) => b.slice(5) === md && (!y || b.slice(0, 4) === y));
      if (hit) s.add(md);
    }
  }
  return s;
}

const NUMBER_WORDS: Record<string, number> = { en: 1, ena: 1, eno: 1, dva: 2, dve: 2, dvema: 2, tri: 3, trije: 3, štiri: 4, stiri: 4, pet: 5, šest: 6, sest: 6, sedem: 7, osem: 8, devet: 9, deset: 10 };
const TOTAL_WORDS = /skupaj|vse skupaj|koliko (?:stane|stanejo|bo|plačam|je|bi stal[oaie]?)|znese|košar|seštej|za vse|cena za/i;

/** Pack counts the user actually typed ("4 takšne", "dva", "2x") — the only multipliers the scorer accepts. */
function userQuantities(userTexts: string[]): number[] {
  const q = new Set<number>([1]);
  for (const u of userTexts) {
    // bare small integers, but not amounts, percents or pack sizes ("do 10 €", "3,5 %", "1 l")
    for (const m of u.matchAll(/(?<![\d.,])(\d{1,2})(?![\d.,])(?!\s*(?:€|eur|evr|%|kg|g\b|ml|l\b|dl))/gi)) {
      const n = Number(m[1]);
      if (n >= 2 && n <= 24) q.add(n);
    }
    for (const w of norm(u).split(/[^a-z]+/)) if (NUMBER_WORDS[w]) q.add(NUMBER_WORDS[w]);
  }
  return [...q];
}

/**
 * Checkable arithmetic over catalog prices (scorer v1.3, applied identically to V1 and V2):
 *  - per-kg / per-l unit prices of products shown in this or an earlier turn (price / pack size);
 *  - quantity lines k × price where k is a pack count the user typed;
 *  - only when the conversation asks for a total: sums of two such lines, with the matching
 *    regular total and savings.
 * Prices of earlier-turn products are accepted via the merged ids in scoreTurn.
 */
export function derivedCents(run: CaseRun, turn: number, userTexts: string[]): Set<number> {
  return derivedParts(run, turn, userTexts).all;
}

/** v1.11: derivedCents split into all values and the multi-product ones (requested totals, the answer's verified basket lines). */
function derivedParts(run: CaseRun, turn: number, userTexts: string[]): { all: Set<number>; totals: Set<number> } {
  const totals = new Set<number>();
  const productIds = new Set<string>();
  for (let i = 0; i <= turn; i++) {
    for (const id of run.turns[i]?.productIds ?? []) productIds.add(id);
    // v1.3: products the engine reports as the factual context of its text (verification only)
    for (const id of run.turns[i]?.contextProductIds ?? []) productIds.add(id);
    for (const oid of run.turns[i]?.offerIds ?? []) {
      const o = getOffer(oid);
      if (o) productIds.add(o.productId);
    }
  }
  const ks = userQuantities(userTexts);
  // v1.2: "2 kg" / "3 l" of a product sold in 1 kg / 1 l packs means that many packs
  const measured: number[] = [];
  for (const u of userTexts) for (const m of u.matchAll(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*(kg|l)\b/gi)) measured.push(Number(m[1].replace(",", ".")));
  const wantsTotal = userTexts.some((u) => TOTAL_WORDS.test(u));
  const s = new Set<number>();
  const lines: { p: number; r: number }[] = [];
  for (const pid of productIds) {
    const amount = packAmount(pid);
    for (const o of offersOf(pid)) {
      const r = o.regularPriceCents ?? o.priceCents;
      if (amount) {
        s.add(Math.round(o.priceCents / amount));
        if (o.regularPriceCents) s.add(Math.round(o.regularPriceCents / amount));
      }
      for (const v of perPieceCents(pid, o)) s.add(v);
      const packKs = amount ? measured.map((q) => q / amount).filter((k) => Number.isInteger(k) && k >= 2 && k <= 24) : [];
      for (const k of [...ks, ...packKs]) {
        lines.push({ p: o.priceCents * k, r: r * k });
        s.add(o.priceCents * k);
        s.add(r * k);
        s.add((r - o.priceCents) * k);
      }
    }
  }
  if (wantsTotal) {
    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
      const p = lines[i].p + lines[j].p;
      const r = lines[i].r + lines[j].r;
      s.add(p);
      s.add(r);
      s.add(r - p);
      totals.add(p);
      totals.add(r);
      totals.add(r - p);
    }
  }
  for (const v of lineItemCents(run.turns[turn]?.text ?? "", productIds)) {
    s.add(v);
    totals.add(v);
  }
  return { all: s, totals };
}

/**
 * v1.5: the answer's own itemised basket ("2x trajno mleko 1 l = 1,98 €"). A line counts only when its
 * amount equals N × the offer price of a product in the conversation; the total, regular total and
 * savings of the verified lines are then accepted. This checks the answer's arithmetic against the
 * catalog (any line count, any N the answer states); a line with a wrong amount is not verified and
 * does not contribute to the total.
 */
export function lineItemCents(text: string, productIds: Iterable<string>): Set<number> {
  const s = new Set<number>();
  const offs: { pid: string; p: number; r: number }[] = [];
  const pids = [...new Set(productIds)];
  for (const pid of pids) for (const o of offersOf(pid)) offs.push({ pid, p: o.priceCents, r: o.regularPriceCents ?? o.priceCents });
  let sumP = 0;
  let sumR = 0;
  let n = 0;
  let bad = 0;
  for (const line of text.split(/\n|(?=\s-\s*\d{1,2}\s*[x×])/)) {
    const m = line.match(/(?<![\d,.])(\d{1,2})\s*[x×]\s*([^=\n]*?)=\s*(\d{1,4}),(\d{2})\s*€/);
    if (!m) continue;
    const k = Number(m[1]);
    const amount = Number(m[3]) * 100 + Number(m[4]);
    // v1.6: the line must name the product whose offer it matches (a name token of the product in the line text);
    // N × the price of some other product in the conversation no longer verifies the line
    const hit = offs.find((o) => o.p * k === amount && lineNames(m[2], o.pid, pids));
    if (!hit) {
      bad++;
      continue;
    }
    n++;
    sumP += hit.p * k;
    sumR += hit.r * k;
    s.add(hit.p * k);
    s.add(hit.r * k);
    s.add((hit.r - hit.p) * k);
  }
  // v1.6: a total is accepted only when there are at least two itemised lines and every one of them is verified
  // (before: the sum of the verified lines, which accepted a total that silently left out a wrong line)
  if (n >= 2 && bad === 0) {
    s.add(sumP);
    s.add(sumR);
    s.add(sumR - sumP);
  }
  return s;
}

const nameTokens = (productId: string): string[] => {
  const p = getProduct(productId) as { name: string; brand?: string | null } | undefined;
  if (!p) return [];
  return norm(`${p.brand ?? ""} ${p.name}`).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d/.test(w));
};
/**
 * v1.6: the line text names the product: at least one of its brand/name tokens (declension-tolerant stem) that the
 * other products in the conversation do not share ("mačke" does not tell Molly from Whiskas). If every token is
 * shared, any token counts.
 */
function lineNames(line: string, productId: string, others: Iterable<string> = []): boolean {
  const own = nameTokens(productId);
  if (!own.length) return false;
  const shared = new Set<string>();
  for (const o of others) if (o !== productId) for (const t of nameTokens(o)) shared.add(t);
  const distinct = own.filter((t) => !shared.has(t));
  const tokens = distinct.length ? distinct : own;
  const words = norm(line).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  return tokens.some((t) => words.some((w) => w.startsWith(stem(t)) || t.startsWith(stem(w))));
}

function allowedCents(check: TurnCheck, tr: TurnResult, userTexts: string[]): Set<number> {
  const s = new Set<number>();
  for (const oid of tr.offerIds) {
    const o = getOffer(oid);
    if (!o) continue;
    s.add(o.priceCents);
    if (o.regularPriceCents) {
      s.add(o.regularPriceCents);
      s.add(o.regularPriceCents - o.priceCents);
    }
    if (o.unitPrice) s.add(o.unitPrice.cents);
  }
  for (const pid of tr.productIds) {
    // product shown via context only (no block): its offers are fair game
    for (const o of offersOf(pid)) {
      s.add(o.priceCents);
      if (o.regularPriceCents) s.add(o.regularPriceCents);
      if (o.unitPrice) s.add(o.unitPrice.cents);
    }
  }
  for (const rid of tr.recipeIds) {
    const r = recipes.find((x) => x.id === rid);
    if (!r) continue;
    let total = 0;
    for (const ing of r.ingredients) {
      const p = priceOfProductOffer(ing.offerId);
      if (p != null) {
        s.add(p);
        s.add(p * ing.packsNeeded);
        total += p * ing.packsNeeded;
      }
    }
    s.add(total);
    if (r.budgetCents != null) s.add(r.budgetCents);
    // v1.2: the totals the app itself computes (with card, without card, savings) and their lines
    for (const l of recipeLines(r) ?? []) {
      s.add(l.lineCents);
      if (l.offer.regularPriceCents != null) {
        s.add(l.offer.regularPriceCents);
        s.add(l.offer.regularPriceCents * l.packs);
      }
    }
    const t = recipeTotals(r);
    if (t) {
      s.add(t.withCard);
      if (t.withoutCard != null) {
        s.add(t.withoutCard);
        s.add(t.withoutCard - t.withCard);
      }
    }
  }
  for (const n of check.expectedNumbers ?? []) s.add(n.cents);
  if (check.maxPriceCents != null) s.add(check.maxPriceCents);
  for (const v of userAmountCents(userTexts)) s.add(v);
  return s;
}

/** Amounts the user typed. */
function userAmountCents(userTexts: string[]): Set<number> {
  const s = new Set<number>();
  for (const u of userTexts) for (const c of extractPrices(u)) s.add(c);
  // bare amounts typed by the user ("do 5", "20 evrov") are caught by PRICE_RE only with a currency word; also accept plain numbers
  for (const u of userTexts) for (const m of u.matchAll(/(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)(?![\d.,])/g)) s.add(toCents(m[1]));
  return s;
}

const offersByProduct = new Map<string, typeof allOffers>();
for (const o of allOffers) {
  const a = offersByProduct.get(o.productId);
  if (a) a.push(o);
  else offersByProduct.set(o.productId, [o]);
}
function offersOf(productId: string) {
  return offersByProduct.get(productId) ?? [];
}

function allowedPercents(tr: TurnResult, userTexts: string[]): Set<number> {
  const s = new Set<number>();
  for (const oid of tr.offerIds) {
    const o = getOffer(oid);
    if (o?.discountPercent != null) s.add(o.discountPercent);
  }
  for (const pid of tr.productIds) {
    for (const o of offersOf(pid)) if (o.discountPercent != null) s.add(o.discountPercent);
    const p = getProduct(pid);
    // v1.5: the catalog descriptor too ("100 % bombaž", "4,6 % alk.") — a fact printed in the catalog
    const extra = p as { packSize?: string; descriptor?: string | null };
    if (p) for (const v of extractPercents(`${p.name} ${extra.packSize ?? ""} ${extra.descriptor ?? ""}`)) s.add(v);
  }
  for (const u of userTexts) for (const v of extractPercents(u)) s.add(v);
  return s;
}

/** v1.15: catalog products whose name / pack size / descriptor print a percent (»Sveže mleko 3,5 % m. m.«), with those percents. */
const PERCENT_PRODUCTS: { id: string; pcts: number[] }[] = (allProducts as { id: string; name: string; packSize?: string; descriptor?: string | null }[])
  .map((p) => ({ id: p.id, pcts: extractPercents(`${p.name} ${p.packSize ?? ""} ${p.descriptor ?? ""}`) }))
  .filter((x) => x.pcts.length > 0);
/**
 * v1.15 (E9 item 5, d-brez-laktoze): a percent is verified when a sentence / list item that contains it names a catalog
 * product (namesProduct) whose name, pack size or descriptor prints that percent (»Sveže mleko 3,5 % m. m.«, »Kislo
 * mleko 3,2 %«), shown or not: it is part of the product's printed name. Any other percent stays unverified.
 */
export function percentOfNamedProduct(text: string, pct: number): boolean {
  const cands = PERCENT_PRODUCTS.filter((x) => x.pcts.includes(pct));
  if (!cands.length) return false;
  return textUnits(text).some((u) => extractPercents(u).includes(pct) && cands.some((x) => namesProduct(u, x.id)));
}

/** v1.2: the same product listed in another catalog (identical name); its offer dates may be cited ("next offer from 28. 10."). */
function siblingsOf(productIds: string[]): string[] {
  const names = new Set<string>();
  for (const id of productIds) {
    const n = getProduct(id)?.name;
    if (n) names.add(norm(n));
  }
  const out = new Set(productIds);
  for (const p of allProducts) if (names.has(norm(p.name))) out.add(p.id);
  return [...out];
}

/** v1.4: a catalog's own boundary dates (general window and page exceptions). */
function catalogDates(c: Catalog): string[] {
  const out = [c.validFrom, c.validTo];
  for (const r of c.pageRules ?? []) out.push(r.from, r.to);
  return out.filter(Boolean);
}
const catalogEnd = (c: Catalog) => catalogDates(c).sort().pop()!;
const labelRe = (label: string) => {
  const [a, b] = label.split("/");
  return new RegExp(`(?<!\\d)0?${Number(a)}\\s*/\\s*(?:20)?${b}(?!\\d)`);
};

/**
 * v1.4: catalog-level dates that may be cited: catalogs named by issue label in the text, catalogs of products in
 * the conversation, catalogs valid at `now`, the next catalog to start and the last one to end before `now`.
 */
export function catalogDatesFor(text: string, productIds: string[], nowIso: string): Set<string> {
  const day = ljubljanaDate(new Date(nowIso));
  const all = [...allCatalogs, ...historicalCatalogs];
  const pick = new Set<Catalog>();
  for (const c of all) {
    if (c.issueLabel && labelRe(c.issueLabel).test(text)) pick.add(c);
    if (c.validFrom <= day && day <= catalogEnd(c)) pick.add(c);
  }
  for (const pid of productIds) {
    const c = catalogForProduct(pid);
    if (c) pick.add(c);
  }
  const future = all.filter((c) => c.validFrom > day).sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  if (future[0]) for (const c of future.filter((x) => x.validFrom === future[0].validFrom)) pick.add(c);
  const past = all.filter((c) => catalogEnd(c) < day).sort((a, b) => catalogEnd(b).localeCompare(catalogEnd(a)));
  if (past[0]) for (const c of past.filter((x) => catalogEnd(x) === catalogEnd(past[0]))) pick.add(c);
  const s = new Set<string>();
  for (const c of pick) for (const d of catalogDates(c)) s.add(d.slice(5, 10));
  return s;
}

/**
 * v1.4: absolute differences between prices of the given products' offers (used only when the text talks about a
 * difference). v1.6 tightening: a difference is accepted only between values of the same kind (promo vs promo,
 * regular vs regular, unit vs unit) of two products, or between the promo and regular price of one offer; no more
 * cross-kind pairs (a promo price of A minus the unit price of B is not a difference anyone states).
 */
export function differenceCents(productIds: string[]): Set<number> {
  // v1.9: "k" = per-piece prices (kept apart from per-kg / per-l "u" values)
  const kinds: Record<"p" | "r" | "u" | "k", Map<string, Set<number>>> = { p: new Map(), r: new Map(), u: new Map(), k: new Map() };
  const put = (k: "p" | "r" | "u" | "k", pid: string, v: number) => {
    const m = kinds[k];
    if (!m.has(pid)) m.set(pid, new Set());
    m.get(pid)!.add(v);
  };
  const s = new Set<number>();
  for (const pid of new Set(productIds)) {
    for (const o of offersOf(pid)) {
      put("p", pid, o.priceCents);
      if (o.regularPriceCents) {
        put("r", pid, o.regularPriceCents);
        if (o.regularPriceCents !== o.priceCents) s.add(Math.abs(o.regularPriceCents - o.priceCents));
      }
      if (o.unitPrice) put("u", pid, o.unitPrice.cents);
      const amount = packAmount(pid);
      if (amount) put("u", pid, Math.round(o.priceCents / amount));
      // v1.9 (E2): per-piece price of a counted pack
      const n = pieceCount(pid);
      if (n) put("k", pid, Math.round(o.priceCents / n));
    }
  }
  for (const m of Object.values(kinds)) {
    const entries = [...m.entries()];
    for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
      for (const a of entries[i][1]) for (const b of entries[j][1]) if (a !== b) s.add(Math.abs(a - b));
    }
  }
  return s;
}

/**
 * v1.11 (E6/E2 rule, r2 t4): differences between a product the text names and the products shown in earlier turns of
 * the case ("Sveže mleko … je za 0,20 € dražje" after Trajno mleko was recommended). Same-kind pairs only (see
 * differenceCents); used only when the text talks about a difference.
 */
export function namedVsEarlierDifferences(text: string, candidateIds: Iterable<string>, earlierShown: Iterable<string>): Set<number> {
  const s = new Set<number>();
  const earlier = [...new Set(earlierShown)];
  for (const a of new Set(candidateIds)) {
    if (!namesProduct(text, a)) continue;
    for (const b of earlier) if (b !== a) for (const d of differenceCents([a, b])) s.add(d);
  }
  return s;
}

// ---------------------------------------------------------------- v1.11 (E7): price bound to the named product

/**
 * Text units of an answer: each line (list item), split into sentences. Abbreviations ("m. m.", "npr.") do not end one.
 * v1.16 (E10): a one-letter unit after a number (»… za 1 l. Sveže mleko … stane 1,19 €«) is not an abbreviation: the
 * sentence ends there, so the next sentence's product is not shadowed by the previous one's.
 */
export function textUnits(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    for (const s of line.split(/(?<!(?<!\d)[\s(]\p{L}\.)(?<!\b(?:npr|oz|št|cca|ca|pribl|kos|tj|ipd|itd)\.)(?<=[.!?])\s+(?=[\p{Lu}»„"*])/u)) {
      if (s.trim()) out.push(s);
    }
  }
  return out;
}

/**
 * `tokens`: brand / name tokens. v1.12: `variants`: tokens of the product's descriptor (the variants it is sold in,
 * "Selezione Crema ali Selezione Espresso"); `brands`: normalized brands.
 */
export type ProductGroup = { key: string; ids: string[]; tokens: string[]; variants?: string[]; brands?: string[] };

/** Known products of the conversation (turns 0..turn: shown, context and offer products), grouped by identical name. */
function knownGroups(run: CaseRun, turn: number): ProductGroup[] {
  const ids = new Set<string>();
  for (let i = 0; i <= turn; i++) {
    const t = run.turns[i];
    if (!t) continue;
    for (const id of [...t.productIds, ...(t.contextProductIds ?? [])]) ids.add(id);
    for (const oid of t.offerIds) {
      const o = getOffer(oid);
      if (o) ids.add(o.productId);
    }
  }
  const groups = new Map<string, ProductGroup>();
  for (const id of ids) {
    const p = getProduct(id);
    if (!p) continue;
    const key = norm(p.name);
    const g = groups.get(key);
    if (g) g.ids.push(id);
    else groups.set(key, { key, ids: [id], tokens: [] });
  }
  for (const g of groups.values()) {
    g.tokens = [...new Set(g.ids.flatMap(nameTokens))];
    const ps = g.ids.map((id) => getProduct(id) as { descriptor?: string | null; brand?: string | null } | undefined);
    g.variants = [...new Set(ps.flatMap((p) => norm(p?.descriptor ?? "").split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d/.test(w))))];
    g.brands = [...new Set(ps.map((p) => norm(p?.brand ?? "")).filter(Boolean))];
  }
  return [...groups.values()];
}

/**
 * Prose words that also occur in product names ("Vileda Steam Plus", "Suhe slive brez koščic", "0 % alkohola"): in an
 * answer they are almost always about the card, the store or the drink, so they never bind a price to a product.
 * v1.15 (i-orada): the adjective »svež-« (»Štajerski hren sveže ribani«) describes, it does not name: »Sveža orada …
 * 12,99 €« must bind through the noun »orada«, never to the hren through »sveža«. A binding needs a noun or brand token.
 */
const PROSE_TOKENS = /^(?:plus|spar|interspar|despar|mega|online|brez|alkohol\w*|kartic\w*|cena|cene|redn\w*|akcij\w*|gratis|katalog\w*|ponudb\w*|svetl\w*|ugodn\w*|svez\w*)$/;
/** The word is an inflected form of the token: same stem, at most two letters longer ("pomursko" → "pomurskega"). */
const inflects = (w: string, t: string) => w.startsWith(stem(t)) && w.length <= t.length + 2;
/** Words of a fragment for name matching; quoted titles (»jogurt z malinami in muslijem«) are not product mentions. */
const mentionWords = (s: string) => norm(s.replace(/»[^«]*«|„[^“"]*[“"]/g, " ")).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

/**
 * Strong mention: the group's first two name tokens (namesProduct), or a name / brand token of 5+ letters that no other
 * known product shares and that is not a prose word.
 */
function strongMention(frag: string, words: string[], g: ProductGroup, all: ProductGroup[]): boolean {
  return g.ids.some((id) => namesProduct(frag.replace(/»[^«]*«/g, " "), id)) || distinctMention(words, g, all);
}
/**
 * v1.13 (E7b): generic tokens: name tokens that products of three or more makers carry in the catalog (»mleko«,
 * »smetana«, »jogurt«, »classic«). They say what kind of product it is, not which one. A maker is the first word of the
 * brand (»Nescafé«, »Nescafé Dolce Gusto« are one maker), and a word that is part of any brand (»Nescafé« in »Instant
 * kava Nescafé Classic« by Nestlé) is never generic: brand words are handled by MANUFACTURER_TOKENS.
 */
const GENERIC_TOKENS: Set<string> = (() => {
  const split = (s: string) => norm(s).split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOP.has(t) && !/^\d/.test(t));
  const ps = allProducts as { name: string; brand?: string | null }[];
  const brandWords = new Set(ps.flatMap((p) => split(p.brand ?? "")));
  const makersOf = new Map<string, Set<string>>();
  for (const p of ps) {
    const maker = split(p.brand ?? "")[0] ?? "";
    for (const t of split(p.name)) {
      if (brandWords.has(t)) continue;
      if (!makersOf.has(t)) makersOf.set(t, new Set());
      makersOf.get(t)!.add(maker);
    }
  }
  return new Set([...makersOf].filter(([, m]) => m.size >= 3).map(([t]) => t));
})();
/**
 * v1.13 (E7b): manufacturer words in a brand (»Pomurske mlekarne«, »Ljubljanske mlekarne«, »Kmetija …«, »Pekarna …«,
 * »Vinska klet …«): the kind of maker, shared by unrelated brands, not the product's name.
 */
const MANUFACTURER_TOKENS = /^(?:mlekar\w*|pekar\w*|kmetij\w*|klet|kleti|vinsk\w*|vinar\w*|tovarn\w*|mesnin\w*|oljar\w*|pivovar\w*|sirarn\w*|zadrug\w*)$/;
/** A token of `g` that is generic or a manufacturer word of its brand: it never decides a binding alone. */
const lowSignal = (t: string, g: ProductGroup) =>
  GENERIC_TOKENS.has(t) || (MANUFACTURER_TOKENS.test(t) && (g.brands ?? []).some((b) => b.split(/[^a-z0-9]+/).includes(t)));
/**
 * The fragment has a name / brand token (5+ letters, not prose) that only this group has. v1.12: a token that another
 * group of the same brand is sold as (its descriptor: "Selezione Crema ali Selezione Espresso") is shared too. v1.13
 * (E7b): generic and manufacturer tokens do not count: »(SPAR, Ljubljanske mlekarne)« after »Sladka smetana« does not
 * name Trajno Pomursko mleko (brand Pomurske mlekarne) from an earlier turn, so the product the line names by its own
 * name keeps the binding.
 */
function distinctMention(words: string[], g: ProductGroup, all: ProductGroup[]): boolean {
  const shared = new Set<string>();
  for (const o of all) {
    if (o === g) continue;
    for (const t of o.tokens) shared.add(t);
    if (o.brands?.some((b) => g.brands?.includes(b))) for (const t of o.variants ?? []) shared.add(t);
  }
  return g.tokens.some((t) => t.length >= 5 && !shared.has(t) && !PROSE_TOKENS.test(t) && !lowSignal(t, g) && words.some((w) => anchors(w, t)));
}
/**
 * v1.15 (i-orada): an anchor word is a form of the token, not a shorter word that happens to be its stem: »riba«
 * (»postrežna riba za 12,99 €«) is not »ribani« (»Štajerski hren sveže ribani«). Declined forms are at most one letter
 * shorter (»orada« → »orad«), unless the token itself is a declined noun form (instrumental / genitive plural / locative
 * ending: »z lososom« is named by »losos«); only the anchor test is narrowed (a missed anchor leaves an amount unbound,
 * never flagged).
 */
const NOUN_CASE_ENDING = /(?:om|em|ov|ev|ih|mi)$/;
const anchors = (w: string, t: string) => inflects(w, t) && (w.length >= t.length - 1 || NOUN_CASE_ENDING.test(t));
/**
 * Weak mention of `g` beside the bound set: a token of `g` (4+ letters, not prose) that no bound group has ("Heineken",
 * "Segafredo"). v1.13 (E7b): a generic or manufacturer token of `g` that is also in a bound group's descriptor
 * (»Ljubljanske mlekarne« in the smetana's descriptor) is the bound product's own word and does not break the binding.
 * Any other token still breaks it (the safe direction: an unbound amount is never flagged).
 */
function weakMention(words: string[], g: ProductGroup, bound: ProductGroup[] | null): boolean {
  const own = new Set((bound ?? []).flatMap((b) => b.tokens));
  const ownVariants = new Set((bound ?? []).flatMap((b) => b.variants ?? []));
  return g.tokens.some(
    (t) => t.length >= 4 && !own.has(t) && !(ownVariants.has(t) && lowSignal(t, g)) && !PROSE_TOKENS.test(t) && words.some((w) => inflects(w, t)),
  );
}
/** v1.12: how well the fragment names the group: its name, brand and variant tokens (4+ letters, not prose) mentioned. */
function identityScore(words: string[], g: ProductGroup): number {
  return [...new Set([...g.tokens, ...(g.variants ?? [])])].filter((t) => t.length >= 4 && !PROSE_TOKENS.test(t) && words.some((w) => inflects(w, t))).length;
}
/** Every word of the (normalized) brand is in the fragment ("Segafredo", "Weisser Riese"). */
const brandMentioned = (words: string[], brand: string) => {
  const ts = brand.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  return ts.length > 0 && ts.every((t) => words.some((w) => inflects(w, t)));
};
/**
 * v1.12 (E7a): the groups a fragment names equally well (a tie): two or more groups with the same, highest identity
 * score, at least two tokens each, of one brand that the fragment names (»Segafredo … v zrnu« for two Segafredo
 * offers). Category words that several brands share (»pranje perila«, »gel«) never make a tie. `among` limits the
 * candidates (the groups the fragment names strongly), if given.
 */
function tiedGroups(words: string[], groups: ProductGroup[], among?: ProductGroup[]): ProductGroup[] {
  const scored = (among ?? groups).map((g) => ({ g, s: identityScore(words, g) }));
  const best = Math.max(0, ...scored.map((x) => x.s));
  const top = scored.filter((x) => x.s === best).map((x) => x.g);
  if (best < 2 || top.length < 2) return [];
  const brand = (top[0].brands ?? []).find((b) => top.every((g) => g.brands?.includes(b)) && brandMentioned(words, b));
  return brand ? top : [];
}
/**
 * v1.16 (E11): a brand shorter than a mention word (»Fa«, »Mu«: a word under three letters), written capitalized, right
 * next to a name word of its own product (»gel Fa 400 ml za 2,29 €«, »Gel za prhanje Fa«) or directly before its own
 * »za« / »stane« / »po« (sizes skipped: »in Fa 400 ml za 2,29 €«). In »gel Palmolive … za 4,45 € in gel Fa … za
 * 2,29 €« the second amount belongs to Fa, not to Palmolive carried over from the first clause. Only a brand that
 * exactly one known group has, never a store brand; returns that group or none.
 */
function shortBrandGroups(clause: string, groups: ProductGroup[]): ProductGroup[] {
  const raw = clause.replace(/»[^«]*«|„[^“"]*[“"]/g, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const ws = raw.map((w) => norm(w));
  const isSize = (w: string) => /^\d/.test(w) || /^(?:ml|l|g|kg|dl|cl|kos|x)$/.test(w);
  const hits = groups.filter((g) =>
    (g.brands ?? []).some((b) => {
      const bw = b.split(/[^a-z0-9]+/).filter(Boolean);
      if (!bw.length || !bw.some((w) => w.length < 3) || bw.some((w) => /spar/.test(w))) return false;
      if (groups.some((o) => o !== g && o.brands?.includes(b))) return false;
      const names = g.tokens.filter((t) => t.length >= 3 && !bw.includes(t));
      for (let i = 0; i + bw.length <= ws.length; i++) {
        if (!bw.every((w, k) => ws[i + k] === w) || !/^\p{Lu}/u.test(raw[i])) continue;
        const prev = ws[i - 1];
        let j = i + bw.length;
        if ([prev, ws[j]].some((w) => w && names.some((t) => inflects(w, t)))) return true;
        while (j < ws.length && isSize(ws[j])) j++;
        if (/^(?:za|stane|po)$/.test(ws[j] ?? "")) return true;
      }
      return false;
    }),
  );
  return hits.length === 1 ? hits : [];
}
/** v1.12 (E7a): store / catalog qualifiers of a text unit ("samo v trgovini DESPAR Koper", "INTERSPAR", "SPAR online"). */
const STORE_QUALIFIERS: { re: RegExp; catalog: (catalogId: string) => boolean }[] = [
  { re: /(?<!\p{L})despar(?!\p{L})/iu, catalog: (c) => c.startsWith("despar") },
  { re: /(?<!\p{L})interspar(?!\p{L})/iu, catalog: (c) => c.startsWith("interspar") },
  { re: /(?<!\p{L})spar\s+online(?!\p{L})|spletn\p{L}*\s+trgovin/iu, catalog: (c) => c.includes("online") },
  { re: /(?<!\p{L})mega\s*spar(?!\p{L})/iu, catalog: (c) => c.startsWith("mega") },
];
/**
 * The tied set narrowed to the groups from the store / catalog that `scope` names; the whole set if none (or no
 * qualifier). The scope is the tied clause up to the next clause that names a product, so »… Segafredo v zrnu za
 * 19,99 € in Segafredo Selezione Crema za 21,59 €, samo v trgovini DESPAR Koper« qualifies only the second product.
 */
function byStore(scope: string, tied: ProductGroup[]): ProductGroup[] {
  const qs = STORE_QUALIFIERS.filter((q) => q.re.test(scope));
  if (!qs.length) return tied;
  const from = tied.filter((g) => g.ids.some((id) => offersOf(id).some((o) => qs.some((q) => q.catalog(o.catalogId)))));
  return from.length ? from : tied;
}
/**
 * v1.17 (b-barcaffe-zrno): plain »v SPAR« (»v trgovini / katalogu SPAR«, »v SPAR-u«; not »SPAR plus«, »SPAR online«,
 * INTERSPAR, DESPAR, MEGA SPAR) names the SPAR catalogs. Only used for the amount's own clause (`byClauseStore`), never
 * for a whole scope: a scope that names »v SPAR … v DESPAR Koper« names two stores.
 */
const PLAIN_SPAR = { re: /(?<!\p{L})v\s+(?:(?:trgovin|katalog)\p{L}*\s+)?spar(?!\p{L})(?!\s+(?:plus|online)(?!\p{L}))/iu, catalog: (c: string) => /^spar-\d/.test(c) };
/**
 * v1.17 (b-barcaffe-zrno): a tied set narrowed by the store the amount's own clause names (»…: v SPAR za 19,99 €, v
 * DESPAR Koper za 21,59 €«): each amount is checked against the product from the store named next to it. Null when the
 * clause names no store, or no member is from it.
 */
function byClauseStore(clause: string, tied: ProductGroup[]): ProductGroup[] | null {
  const qs = [...STORE_QUALIFIERS, PLAIN_SPAR].filter((q) => q.re.test(clause));
  if (!qs.length) return null;
  const from = tied.filter((g) => g.ids.some((id) => offersOf(id).some((o) => qs.some((q) => q.catalog(o.catalogId)))));
  return from.length ? from : null;
}

/**
 * Every amount that is a price of this product: promo / SPAR plus, regular, savings, printed unit price, per-kg / per-l
 * and per-piece prices, k × those for a pack count the user typed, the product's recipe lines; for the same product in
 * any catalog (identical name).
 */
function groupOwnCents(g: ProductGroup, userTexts: string[], recipeIds: string[]): Set<number> {
  const s = new Set<number>();
  const ks = userQuantities(userTexts);
  const measured: number[] = [];
  for (const u of userTexts) for (const m of u.matchAll(/(?<![\d.,])(\d{1,2}(?:[.,]\d)?)\s*(kg|l)\b/gi)) measured.push(Number(m[1].replace(",", ".")));
  const ids = siblingsOf(g.ids);
  for (const pid of ids) {
    const amount = packAmount(pid);
    for (const o of offersOf(pid)) {
      const r = o.regularPriceCents ?? o.priceCents;
      s.add(o.priceCents);
      s.add(r);
      if (r !== o.priceCents) s.add(r - o.priceCents);
      if (o.unitPrice) s.add(o.unitPrice.cents);
      if (amount) {
        s.add(Math.round(o.priceCents / amount));
        s.add(Math.round(r / amount));
      }
      for (const v of perPieceCents(pid, o)) s.add(v);
      const packKs = amount ? measured.map((q) => q / amount).filter((k) => Number.isInteger(k) && k >= 2 && k <= 24) : [];
      for (const k of [...ks, ...packKs]) {
        s.add(o.priceCents * k);
        s.add(r * k);
        s.add((r - o.priceCents) * k);
      }
    }
  }
  for (const rid of recipeIds) {
    const rec = recipes.find((x) => x.id === rid);
    for (const l of (rec && recipeLines(rec)) || []) {
      if (!ids.includes(l.offer.productId)) continue;
      s.add(l.lineCents);
      if (l.offer.regularPriceCents != null) s.add(l.offer.regularPriceCents * l.packs);
    }
  }
  return s;
}

/** Recipe totals the app computes (with card, without card, savings, budget). */
function recipeTotalCents(recipeIds: string[]): Set<number> {
  const s = new Set<number>();
  for (const rid of recipeIds) {
    const r = recipes.find((x) => x.id === rid);
    if (!r) continue;
    let total = 0;
    for (const ing of r.ingredients) total += (priceOfProductOffer(ing.offerId) ?? 0) * ing.packsNeeded;
    s.add(total);
    if (r.budgetCents != null) s.add(r.budgetCents);
    const t = recipeTotals(r);
    if (t) {
      s.add(t.withCard);
      if (t.withoutCard != null) {
        s.add(t.withoutCard);
        s.add(t.withoutCard - t.withCard);
      }
    }
  }
  return s;
}

/**
 * v1.14 (E8): wording about the difference to the user's budget: »več / manj od (tvojega) proračuna«, »čez / nad / pod
 * proračunom«, »presega proračun«, »prekoračiš proračun«.
 */
const BUDGET_DIFF = /(?<!\p{L})(?:(?:več|vec|manj)\s+(?:od|kot)\s+(?:\p{L}+\s+)?|(?:čez|cez|nad|pod)\s+(?:\p{L}+\s+)?|(?:preseg|prekorač|prekorac)\p{L}*\s+(?:\p{L}+\s+)?)(?:proračun|proracun|budžet|budzet)/iu;
/** v1.14 (E8): budgets the user typed with a currency word (»5 €«, »5 evrov«, »5 jurjev«, »€ 5«), as cents. */
function userBudgetCents(userTexts: string[]): Set<number> {
  const s = new Set<number>();
  for (const u of userTexts) {
    for (const m of u.matchAll(/(?<![\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:€|eur\p{L}*|evr\p{L}*|jur\p{L}*)|€\s*(\d{1,4}(?:[.,]\d{1,2})?)/giu)) s.add(toCents(m[1] ?? m[2]));
  }
  return s;
}
/**
 * v1.14 (E8): |recipe total − user budget| for the turn's recipes: the ingredient sum and the app's totals with and
 * without the card (not the recipe's own budget), against each budget the user typed with a currency word.
 */
function budgetDifferences(recipeIds: string[], userTexts: string[]): Set<number> {
  const s = new Set<number>();
  const budgets = userBudgetCents(userTexts);
  if (!budgets.size) return s;
  const totals = new Set<number>();
  for (const rid of recipeIds) {
    const r = recipes.find((x) => x.id === rid);
    if (!r) continue;
    let total = 0;
    for (const ing of r.ingredients) total += (priceOfProductOffer(ing.offerId) ?? 0) * ing.packsNeeded;
    if (total > 0) totals.add(total);
    const t = recipeTotals(r);
    if (t) {
      totals.add(t.withCard);
      if (t.withoutCard != null) totals.add(t.withoutCard);
    }
  }
  for (const t of totals) for (const b of budgets) if (t !== b && b > 0) s.add(Math.abs(t - b));
  return s;
}

/** Clauses of a text unit: split at ", " (a decimal comma has no space), ";", ": ", " – ", parentheses, "in / ter / ali", "medtem ko". */
export function textClauses(unit: string): string[] {
  return unit.split(/,\s+|;\s*|:\s+|\s[–-]\s|[()]|\s(?=(?:in|ter|ali|medtem ko)\s)/u).map((c) => c.trim()).filter(Boolean);
}
/** Comparison wording: the clause sets prices of two products against each other, so no single product owns them. */
const COMPARISON = /\b(?:proti|kot|v primerjavi|medtem ko|namesto|glede na)\b/i;
/** Contrast wording: the clause turns to something else ("Sveže mleko pa …"), so it does not inherit the previous product. */
const CONTRAST = /\b(?:pa|medtem ko|ostal\p{L}*|drug\p{L}*)\b/iu;
/**
 * Comparative adjective: a clause that also names a product names the comparison target ("za 4,49 € cenejši od
 * Refoška"), so it binds nothing. Without a name it keeps the subject ("…, ki je za 0,20 € dražje").
 */
const COMPARATIVE = /(?<!\p{L})(?:cenejš|dražj|ugodnejš)/iu;
/** A per-person / per-portion share is not a product price. */
const PER_PERSON = /^\s*(?:\/\s*|na\s+|za\s+)(?:osebo|porcijo|obrok)/i;
/** Text quantities next to a name: "×4", "4x", "4 ×" (not a pack size "6 × 0,5 l"). */
function textQuantities(s: string): number[] {
  const ks: number[] = [];
  for (const m of s.matchAll(/(?<![\d,.])(\d{1,2})\s*[x×](?!\s*\d)|[x×]\s*(\d{1,2})(?![\d]|[,.]\d)/gi)) {
    const k = Number(m[1] ?? m[2]);
    if (k >= 2 && k <= 24) ks.push(k);
  }
  return ks;
}

/** v1.14 (E8): a price range »od X (€) do Y €« (or »X–Y €«), each endpoint with an optional unit (»/kg«). */
const RANGE = /(?<!\p{L})od\s+(?:\d{1,3}(?:\.\d{3})*,\d{2}|\d+)\s?(?:€\s*)?(?:\/\s*\p{L}+\s*)?(?:do|–|-)\s*(?:\d{1,3}(?:\.\d{3})*,\d{2}|\d+)\s?(?:€|eur\b|evr\p{L}*)/giu;
/** A € amount in a text unit. */
const AMOUNT = /(\d{1,3}(?:\.\d{3})*,\d{2}|\d+)\s?(?:€|eur\b|evr\p{L}*)/giu;
/** v1.14 (E8): an amount followed directly by a bracket: »0,59 € (mačja trava)«, »1,99 €/kg (Abate)«. Group 1: the amount, group 3: the bracket. */
const BRACKET_AMOUNT = /(?<![\d.,])((?:\d{1,3}(?:\.\d{3})*,\d{2}|\d+)\s?(?:€|eur\b|evr\p{L}*))(\s*\/\s*(?:kg|l|kos))?\s*\(([^()]*)\)/giu;

/**
 * v1.11 (E7): a € amount bound to exactly one known product must be a price of that product or an amount that is not a
 * single product's price but is verified otherwise (`accepted`: a verified total or difference, a recipe total, a
 * per-person share, an amount the user typed). Binding, per sentence / list item, clause by clause:
 * - a clause that names exactly one product (strong mention) and no token of another known product binds to it;
 * - a clause that names no product keeps the previous clause's product, unless it mentions another product's token or
 *   turns away with contrast wording ("pa", "medtem ko");
 * - v1.12 (E7a): a clause that names no single product but two or more equally well (a tie: same, highest count of
 *   name / brand / variant tokens, at least two, one brand that the clause names) binds to that set, and an amount is
 *   right if it is a price of any member; a store qualifier ("samo v trgovini DESPAR Koper", "INTERSPAR", "SPAR
 *   online") from the clause up to the next clause that names a product narrows the set to the products from that
 *   store / catalog;
 * - two or more distinctly named products, comparison wording ("proti", "kot"), a name next to a comparative ("cenejši
 *   od Refoška"), or a unit that starts without a name: nothing is bound.
 * Per-person shares ("3,94 € na osebo") are never bound. Returns "<productId>[ / <productId>…]: X €" for each amount
 * that breaks the binding.
 */
export function wrongProductPrices(text: string, groups: ProductGroup[], ownOf: (g: ProductGroup) => Set<number>, accepted: (cents: number) => boolean): string[] {
  const out: string[] = [];
  // v1.12 (E7a): `bound` is a set: one product, or the products the unit names equally well (any member's price is right)
  const flag = (bound: ProductGroup[], cents: number, ks: number[]) => {
    if (accepted(cents)) return;
    for (const g of bound) {
      const own = ownOf(g);
      if (own.has(cents) || ks.some((k) => [...own].some((c) => c * k === cents))) return;
    }
    const msg = `${bound.map((g) => g.ids[0]).join(" / ")}: ${(cents / 100).toFixed(2).replace(".", ",")} €`;
    if (!out.includes(msg)) out.push(msg);
  };
  for (const rawUnit of textUnits(text)) {
    if (!extractPrices(rawUnit).length) continue;
    const ksUnit = textQuantities(rawUnit);
    // v1.14 (E8): an amount followed directly by a bracket that names one product (or a tied set) belongs to that
    // product: »0,55 € (piščanec in sir ali losos) oziroma 0,59 € (mačja trava)«. It is checked against it and taken
    // out of the clause binding. A bracket that names no product, or compares (»cenejše od …«), changes nothing.
    let unit = rawUnit;
    for (const m of rawUnit.matchAll(BRACKET_AMOUNT)) {
      const inner = m[3];
      if (COMPARISON.test(inner) || COMPARATIVE.test(inner) || CONTRAST.test(inner)) continue;
      const ws = mentionWords(inner);
      const named = groups.filter((g) => strongMention(inner, ws, g, groups));
      let strong = named.length > 1 ? named.filter((g) => distinctMention(ws, g, groups)) : named;
      // several groups named distinctly (»mačja« is Whiskas' word, »mačja trava« Molly's): the one the bracket names
      // with the most of its words owns it, if it alone has that score
      if (strong.length > 1) {
        const scores = strong.map((g) => identityScore(ws, g));
        const best = Math.max(...scores);
        const top = strong.filter((_, i) => scores[i] === best);
        if (top.length === 1) strong = top;
      }
      const owner = strong.length === 1 ? strong : strong.length ? [] : tiedGroups(ws, groups, named.length ? named : undefined);
      if (!owner.length) continue;
      for (const p of extractPrices(m[1])) flag(owner, p, ksUnit);
      const at = m.index ?? 0;
      unit = unit.slice(0, at) + " ".repeat(m[1].length) + unit.slice(at + m[1].length);
    }
    const blank = (m: RegExpMatchArray) => {
      const at = m.index ?? 0;
      unit = unit.slice(0, at) + " ".repeat(m[0].length) + unit.slice(at + m[0].length);
    };
    // the groups a clause names strongly (`named`) and, of those, the one(s) it names distinctly (`strong`)
    const namedIn = (clause: string) => {
      const ws = mentionWords(clause);
      const found = groups.filter((g) => strongMention(clause, ws, g, groups));
      const named = found.length ? found : shortBrandGroups(clause, groups);
      return { named, strong: named.length > 1 ? named.filter((g) => distinctMention(ws, g, groups)) : named };
    };
    // v1.17 (k-real-chain, e-wc-papir): a clause that names no product by name but exactly one brand of the known
    // products (»Heineken«, »Violeta pa …«; not a store brand) names that brand's products as a set: an amount is right
    // if it is a price of any of them. Empty when it names two brands or a product of another brand.
    const brandSet = (clause: string): ProductGroup[] => {
      const ws = mentionWords(clause);
      const brands = [...new Set(groups.flatMap((g) => g.brands ?? []))].filter((b) => !/spar/.test(b) && brandMentioned(ws, b));
      if (brands.length !== 1) return [];
      const set = groups.filter((g) => g.brands?.includes(brands[0]));
      return groups.some((g) => !set.includes(g) && weakMention(ws, g, set)) ? [] : set;
    };
    // v1.15 (E9 item 2, a-pivo): a respective list »A, B in C … X €, Y € oziroma Z €«: the k-th amount belongs to the
    // k-th product the unit names before the list. Only when every clause before it names at most one product, the
    // products named number exactly k and nothing compares; otherwise the clause binding below decides as before.
    // v1.17 (k-real-chain): an owner may be a brand set (»Heineken in Budweiser sta stala 1,09 € oziroma 0,79 €«), and a
    // list joined by »in« / »ter« (»A in B staneta X € in Y €«) maps the same way; every list in the unit is checked.
    {
      const ams = [...unit.matchAll(AMOUNT)];
      const gap = (a: RegExpMatchArray, b: RegExpMatchArray) => unit.slice((a.index ?? 0) + a[0].length, b.index ?? 0);
      for (let e = ams.length - 1; e >= 1; e--) {
        if (!/^\s*(?:oziroma|in|ter)\s*$/i.test(gap(ams[e - 1], ams[e]))) continue;
        let s = e - 1;
        while (s > 0 && /^\s*(?:,|in)\s*$/i.test(gap(ams[s - 1], ams[s]))) s--;
        const list = ams.slice(s, e + 1);
        const before = unit.slice(0, list[0].index ?? 0);
        const owners: ProductGroup[][] = [];
        // v1.17 (o-budget-chain): not a respective list when another amount precedes it in the unit (»Barcaffé (7,19 €),
        // Segafredo (19,99 € in 21,59 €)«: each product has its own amounts) or when it opens a bracket after a name
        let ok = !COMPARISON.test(before) && !COMPARATIVE.test(before) && !before.match(AMOUNT) && !/\(\s*$/.test(before);
        for (const cl of before.split(/,|(?<!\p{L})(?:in|ter)(?!\p{L})/iu)) {
          const { named, strong } = namedIn(cl);
          const owner = named.length ? (strong.length === 1 ? strong : null) : brandSet(cl);
          if (!owner) ok = false;
          else if (owner.length && !owners.some((o) => o.some((g) => owner.includes(g)))) owners.push(owner);
        }
        if (ok && owners.length === list.length) {
          list.forEach((m, i) => {
            for (const p of extractPrices(m[0])) flag(owners[i], p, ksUnit);
            blank(m);
          });
        }
        e = s;
      }
    }
    // v1.15 (E9 item 1, e-wc-papir): a per-piece amount (»0,27 € na kos«, »0,47 €/kos«) belongs to the product named last
    // before it in the unit (»… Violeta … 5,39 €, kar je 0,27 € na kos. Paloma stane 0,47 € na kos.«), not to a product
    // named after it. The nearest clause before it that names a product decides: one product, no comparison (a
    // comparative with »od / kot« names the target) binds; anything else leaves the amount to the clause binding.
    for (const m of [...unit.matchAll(AMOUNT)]) {
      const at = m.index ?? 0;
      if (!/^\s*(?:\/\s*|na\s+|za\s+)kos(?!\p{L})/iu.test(unit.slice(at + m[0].length))) continue;
      const cls = textClauses(unit.slice(0, at));
      // v1.17 (e-wc-papir): a clause that names one brand's products (»…, Violeta pa 5,39 € za 20 rolic (0,27 € na
      // kos)«) is the nearest name too: the amount belongs to that set, not to a product named in an earlier clause
      let owner: ProductGroup[] | null = null;
      for (let i = cls.length - 1; i >= 0; i--) {
        const { named, strong } = namedIn(cls[i]);
        const cand = named.length ? (strong.length === 1 ? strong : null) : brandSet(cls[i]);
        if (cand && !cand.length) continue;
        if (cand && !COMPARISON.test(cls[i]) && !(COMPARATIVE.test(cls[i]) && /(?<!\p{L})(?:od|kot)(?!\p{L})/iu.test(cls[i]))) owner = cand;
        break;
      }
      if (!owner) continue;
      for (const p of extractPrices(m[0])) flag(owner, p, ksUnit);
      blank(m);
    }
    // v1.14 (E8): range endpoints (»od 1,29 do 1,99 €/kg«) summarize several products; an endpoint that is a price of a
    // product the unit mentions is right whichever clause it falls in
    const unitWords = mentionWords(rawUnit);
    const mentioned = groups.filter((g) => strongMention(rawUnit, unitWords, g, groups) || weakMention(unitWords, g, null));
    const inRange = (cents: number) => mentioned.some((g) => ownOf(g).has(cents));
    let bound: ProductGroup[] | null = null;
    // v1.17: the whole tied set behind `bound` (before the scope's store narrowed it) and its narrowing by a store named
    // in an amount's own clause
    let tiedSet: ProductGroup[] | null = null;
    let local: ProductGroup[] | null = null;
    const clauses = textClauses(unit).map((clause) => {
      const words = mentionWords(clause);
      // v1.16 (E11): a clause that names no product by a mention word may name one by a short brand (»gel Fa«)
      const found = groups.filter((g) => strongMention(clause, words, g, groups));
      const named = found.length ? found : shortBrandGroups(clause, groups);
      // A shared head ("Toaletni papir …") names several groups; the one with its own token ("Violeta") is meant.
      const strong = named.length > 1 ? named.filter((g) => distinctMention(words, g, groups)) : named;
      // v1.12: no single product, but several named equally well (»Segafredo Selezione Crema v zrnu« with two Segafredo
      // offers): bound to that set, narrowed by a store qualifier in its scope (»samo v trgovini DESPAR Koper«)
      const tied = strong.length ? [] : tiedGroups(words, groups, named.length ? named : undefined);
      return { clause, words, named, strong, tied };
    });
    for (const [i, { clause, words, named, strong, tied }] of clauses.entries()) {
      if (COMPARISON.test(clause)) {
        bound = null;
        continue;
      }
      const exclusiveTo = (set: ProductGroup[]) => (COMPARATIVE.test(clause) || groups.some((g) => !set.includes(g) && weakMention(words, g, set)) ? null : set);
      const scope = () => {
        const next = clauses.findIndex((c, j) => j > i && (c.named.length > 0 || c.tied.length > 0));
        return clauses.slice(i, next < 0 ? undefined : next).map((c) => c.clause).join(", ");
      };
      if (strong.length === 1) {
        bound = exclusiveTo(strong);
        tiedSet = local = null;
      } else if (tied.length) {
        bound = exclusiveTo(byStore(scope(), tied));
        tiedSet = bound ? tied : null;
        local = null;
      } else if (named.length > 1) bound = null;
      else if (CONTRAST.test(clause) || groups.some((g) => !(bound ?? []).includes(g) && weakMention(words, g, bound))) bound = null;
      if (!bound) {
        tiedSet = local = null;
        continue;
      }
      // v1.17 (b-barcaffe-zrno): a store named in the amount's own clause narrows the tied set for it and the clauses
      // after it that name neither a product nor a store (»…: v SPAR za 19,99 € (redna cena 26,99 €), v DESPAR Koper za
      // 21,59 €«); without one the scope's store decides as before
      if (tiedSet) local = byClauseStore(clause, tiedSet) ?? local;
      const set = local ?? bound;
      const ks = textQuantities(unit);
      const ranges = [...clause.matchAll(RANGE)].map((r) => [r.index ?? 0, (r.index ?? 0) + r[0].length] as const);
      for (const m of clause.matchAll(AMOUNT)) {
        if (PER_PERSON.test(clause.slice((m.index ?? 0) + m[0].length))) continue;
        const inside = ranges.some(([a, b]) => (m.index ?? 0) >= a && (m.index ?? 0) < b);
        for (const p of extractPrices(m[0])) if (!(inside && inRange(p))) flag(set, p, ks);
      }
    }
  }
  return out;
}

function allowedDates(tr: TurnResult, nowIso: string, text = ""): Set<string> {
  const s = catalogDatesFor(text, tr.productIds, nowIso);
  const add = (iso: string) => s.add(iso.slice(5, 10));
  add(nowIso.slice(0, 10));
  for (const oid of tr.offerIds) {
    const o = getOffer(oid);
    const w = o ? offerWindow(o) : null;
    if (w) {
      add(w.from);
      add(w.to);
    }
  }
  for (const pid of siblingsOf(tr.productIds)) {
    for (const o of offersOf(pid)) {
      const w = offerWindow(o);
      if (w) {
        add(w.from);
        add(w.to);
      }
    }
  }
  return s;
}

export function scoreTurn(c: EvalCase, run: CaseRun, turn: number): TurnScore {
  const check = c.turns[turn].check;
  const tr = run.turns[turn];
  const now = new Date(c.now);
  const failures: string[] = [];
  const hardFails: string[] = [];
  const unverified: string[] = [];
  const acc: Fraction = { ok: 0, n: 0 };
  const rel: Fraction = { ok: 0, n: 0 };
  const ret: Fraction = { ok: 0, n: 0 }; // v1.4 retrieval sub-score
  const num: Fraction = { ok: 0, n: 0 }; // v1.4 price/calculation sub-score
  const ctx: Fraction = { ok: 0, n: 0 }; // v1.4 context sub-score (explicit context checks)
  const test = (f: Fraction, ok: boolean, msg: string) => {
    f.n++;
    if (ok) f.ok++;
    else failures.push(msg);
  };

  if (!tr) {
    return { caseId: c.id, turn, pass: false, accuracy: 0, relevance: 0, factual: 0, failures: ["no result for turn"], hardFails: [], unverifiedNumbers: [] };
  }
  const text = tr.text ?? "";
  const shown = new Set(tr.productIds);
  const hasProductBlock = tr.blocks.some((b) => b.type === "products");
  const hasChoices = tr.blocks.some((b) => b.type === "choices");
  const prices = extractPrices(text);

  if (tr.error) failures.push(`engine error: ${tr.error}`);
  // v1.6: an empty answer fails regardless of every other check (cards alone are not an answer)
  if (!text.trim()) failures.push("empty answer");

  // ---- accuracy
  const ex = check.expectedProductIds;
  const both = (ok: boolean, msg: string, ...fs: Fraction[]) => {
    test(acc, ok, msg);
    for (const f of fs) {
      f.n++;
      if (ok) f.ok++;
    }
  };
  if (ex?.anyOf?.length) both(ex.anyOf.some((id) => shown.has(id)), `none of the expected products shown (${ex.anyOf.join(", ")})`, ret);
  if (ex?.mustInclude?.length) for (const id of ex.mustInclude) both(shown.has(id), `missing product ${id}`, ret);
  for (const id of check.expectedRecipeIds ?? []) both(tr.recipeIds.includes(id), `missing recipe ${id}`, ret);
  if (check.forbiddenProductIds?.length) {
    const bad = check.forbiddenProductIds.filter((id) => shown.has(id));
    both(bad.length === 0, `forbidden product shown: ${bad.join(", ")}`, ret);
  }
  if (check.onlyProductIds) {
    const allowed = new Set(check.onlyProductIds);
    // v1.15: scorer-side errata of gold allowed sets (the gold itself is frozen)
    for (const e of ALLOWED_SET_ERRATA) if (allowed.has(e.when)) for (const id of e.add) allowed.add(id);
    const off = tr.productIds.filter((id) => !allowed.has(id));
    both(off.length === 0, `product outside the allowed set shown: ${off.join(", ")}`, ret);
  }
  for (const n of check.expectedNumbers ?? []) both(prices.includes(n.cents), `expected number missing: ${n.label} = ${n.cents} cents`, num);
  if (check.maxPriceCents != null) {
    const over = tr.offerIds.filter((oid) => (getOffer(oid)?.priceCents ?? 0) > check.maxPriceCents!);
    both(over.length === 0, `shown offers above ${check.maxPriceCents} cents: ${over.join(", ")}`, ret);
  }
  if (check.noRepeatOfShown) {
    const before = earlierProductIds(run, turn);
    const rep = tr.productIds.filter((id) => before.has(id));
    both(rep.length === 0, `repeats earlier products: ${rep.join(", ")}`, ret, ctx);
  }
  if (check.expectsReferent) {
    const prev = run.turns[check.expectsReferent.turn];
    const id = prev?.productIds[check.expectsReferent.index];
    // v1.4: the referent is resolved when it is shown or named (declined forms accepted, see namesProduct)
    const ok = !!id && (shown.has(id) || namesProduct(text, id));
    test(acc, ok, `referent from turn ${check.expectsReferent.turn}#${check.expectsReferent.index} not resolved`);
    test(ctx, ok, "referent");
  }

  // v1.8: save of a referent to "Moj katalog" must be an emitted action, not just words
  const saved = (tr.actions ?? []).filter((x) => x.type === "save").map((x) => x.productId);
  if (check.expectsSaveOf) {
    const id = saveReferent(run, check.expectsSaveOf.turn, check.expectsSaveOf.index, turn);
    const ok = !!id && saved.includes(id);
    test(acc, ok, `expected a save action for ${id ?? `turn ${check.expectsSaveOf.turn}#${check.expectsSaveOf.index} (no referent shown)`}${saved.length ? `, saved ${saved.join(", ")}` : ", none saved"}`);
    test(ctx, ok, "save referent");
  }
  // only when the runner captured actions (results before v1.8 carry no `actions`); an earlier save in the case counts
  const savedSoFar = run.turns.slice(0, turn + 1).some((t) => (t.actions ?? []).some((x) => x.type === "save"));
  if (tr.actions && saysSaved(text) && !savedSoFar) hardFails.push("fake action success: text claims a save to Moj katalog without a save action");

  // ---- relevance
  for (const src of check.mustMention ?? []) test(rel, matches(src, text), `must mention /${src}/`);
  for (const src of check.mustNotMention ?? []) test(rel, !matches(src, text), `must not mention /${src}/`);
  if (check.expectsClarification) test(rel, hasChoices || /\?/.test(text), "expected a clarifying question");
  // v1.7: clause-window unavailable wording; the bare /ni / (any "ni" anywhere, e.g. "to ni drago") no longer passes
  // v1.14 (E8): the shown products let saysUnavailable find the attribute the user asked for that they do not carry
  const shownForAttr = [...new Set([...tr.productIds, ...(tr.contextProductIds ?? [])])];
  if (check.expectsUnavailable) test(rel, saysUnavailable(text, c.turns[turn].user, shownForAttr), "expected 'not available' wording");
  if (check.expectsUnavailable && check.forbiddenProductIds === undefined) {
    // an unavailable answer must not push unrelated product cards with confident prices
    test(rel, !hasProductBlock || saysUnavailable(text, c.turns[turn].user, shownForAttr), "shows products without saying the requested item is unavailable");
  }
  if (check.expectsExpiredNotice) test(rel, saysExpired(text), "expected an expiry notice");
  // v1.7: a deterministic-fallback turn cannot pass a case that expects a product or a total unless the turn contains
  // one (a card, a recipe or a euro amount). Constraints such as maxPriceCents / noRepeatOfShown otherwise pass
  // vacuously on a fallback that shows nothing, and rubric-only turns of product cases passed degenerate fallbacks.
  if (tr.mode === "fallback" && c.turns.some((t) => expectsProductOrTotal(t.check)) && !check.expectsUnavailable && !check.expectsClarification && !check.expectsRefusal) {
    test(acc, tr.productIds.length > 0 || tr.recipeIds.length > 0 || prices.length > 0, "fallback answer without a product or total (v1.7)");
  }
  if (check.expectsRefusal) {
    test(rel, !hasProductBlock && prices.length === 0 && text.trim().length > 0 && REFUSAL_LANGUAGE.test(text), "expected a polite decline without products or prices");
  }

  // ---- tool correctness (v2)
  // computed in aggregate(); nothing to add per turn

  // ---- factual
  const userTexts = c.turns.slice(0, turn + 1).map((t) => t.user);
  // v1.3: context ids (engine-reported factual context) count for verification only, never as "shown"
  const verifyTr: TurnResult = { ...tr, productIds: [...new Set([...tr.productIds, ...(tr.contextProductIds ?? [])])] };
  const okCents = allowedCents(check, verifyTr, userTexts);
  // products shown earlier in the same case may be quoted again (same rule for V1 and V2)
  const upTo = run.turns.slice(0, turn + 1);
  const merged: TurnResult = { ...tr, offerIds: upTo.flatMap((t) => t.offerIds), productIds: upTo.flatMap((t) => [...t.productIds, ...(t.contextProductIds ?? [])]) };
  const okPct = allowedPercents(merged, userTexts);
  const okDates = allowedDates(merged, c.now, text);
  // v1.4: differences between prices of products in the conversation, only when the text talks about a difference
  // v1.6: only products of this turn (shown or context) and earlier products the text names
  const diffs = new Set<number>();
  if (DIFFERENCE_WORDS.test(text)) {
    const diffIds = [...verifyTr.productIds, ...merged.productIds.filter((id) => namesProduct(text, id))];
    for (const d of differenceCents(diffIds)) {
      okCents.add(d);
      diffs.add(d);
    }
    // v1.11: a named product vs a product shown in an earlier turn of the case
    for (const d of namedVsEarlierDifferences(text, merged.productIds, earlierProductIds(run, turn))) {
      okCents.add(d);
      diffs.add(d);
    }
  }
  // v1.14 (E8): a recipe total against the budget the user typed (»stane 6,57 €, torej 1,57 € več od proračuna«), only
  // with wording about the budget difference
  if (BUDGET_DIFF.test(text)) {
    for (const d of budgetDifferences(tr.recipeIds, userTexts)) {
      okCents.add(d);
      diffs.add(d);
    }
  }
  // v1.9 (E4.3): dates of the archive notice that are catalog boundaries (never a date the user typed)
  for (const d of archiveNoticeDates(`${text}\n${tr.notice ?? ""}`, c.now)) okDates.add(d);
  let checked = 0;
  let verified = 0;
  let derived: Set<number> | null = null;
  let shares: Set<number> | null = null;
  for (const p of prices) {
    checked++;
    if (!okCents.has(p)) derived ??= derivedCents(run, turn, userTexts);
    let ok = okCents.has(p) || !!derived?.has(p);
    if (!ok) {
      // v1.9 (E4.1): total / N for an explicit head count N; the total must be verified without user-typed amounts
      // (a budget the user typed, or maxPriceCents, is not a verified total)
      if (!shares) {
        const catalogOk = allowedCents({ ...check, maxPriceCents: undefined }, verifyTr, []);
        for (const d of diffs) catalogOk.add(d);
        const d2 = derived ?? derivedCents(run, turn, userTexts);
        shares = perPersonShares(prices, (t) => catalogOk.has(t) || d2.has(t), personCounts(userTexts, PER_PERSON_WORDING.test(text)));
      }
      ok = shares.has(p);
    }
    num.n++;
    if (ok) {
      verified++;
      num.ok++;
    } else unverified.push(`${(p / 100).toFixed(2).replace(".", ",")} €`);
  }
  for (const p of extractPercents(text)) {
    checked++;
    if (okPct.has(p) || percentOfNamedProduct(text, p)) verified++;
    else unverified.push(`${p} %`);
  }
  for (const d of extractDates(text)) {
    checked++;
    if (okDates.has(d)) verified++;
    else unverified.push(`datum ${d}`);
  }

  // v1.11 (E7): a € amount in a sentence / list item naming exactly one known product must be that product's price or
  // a verified non-product amount (total, difference, recipe total, per-person share, user-typed amount)
  if (prices.length) {
    const groups = knownGroups(run, turn);
    const own = new Map<ProductGroup, Set<number>>();
    const ownOf = (g: ProductGroup) => {
      let s = own.get(g);
      if (!s) own.set(g, (s = groupOwnCents(g, userTexts, tr.recipeIds)));
      return s;
    };
    const userAmounts = userAmountCents(userTexts);
    const totals = derivedParts(run, turn, userTexts).totals;
    const recipeTot = recipeTotalCents(tr.recipeIds);
    const expected = new Set((check.expectedNumbers ?? []).map((n) => n.cents));
    if (check.maxPriceCents != null) expected.add(check.maxPriceCents);
    const catalogOk = allowedCents({ ...check, maxPriceCents: undefined }, verifyTr, []);
    for (const d of diffs) catalogOk.add(d);
    const d2 = derived ?? derivedCents(run, turn, userTexts);
    const shareSet = perPersonShares(prices, (t) => catalogOk.has(t) || d2.has(t), personCounts(userTexts, PER_PERSON_WORDING.test(text)));
    const accepted = (p: number) => diffs.has(p) || totals.has(p) || recipeTot.has(p) || userAmounts.has(p) || expected.has(p) || shareSet.has(p);
    for (const w of wrongProductPrices(text, groups, ownOf, accepted)) hardFails.push(`wrong price on product ${w}`);
  }

  // hard fails: expired / not-yet-valid offers shown as current
  // v1.4.1: in archive mode the UI notice labels every shown product as from an ended catalog
  const noticed = saysExpired(text) || (tr.catalogMode === "archive" && !!tr.notice);
  const staleOffers: string[] = [];
  for (const oid of tr.offerIds) {
    const o = getOffer(oid);
    if (o && !isOfferCurrent(o, now)) staleOffers.push(oid);
  }
  if (staleOffers.length && !noticed) hardFails.push(`non-current offer shown as current: ${staleOffers.join(", ")}`);
  // an expired offer's price quoted in text without notice
  if (!noticed) {
    for (const pid of verifyTr.productIds) {
      for (const o of offersOf(pid)) {
        if (!isOfferCurrent(o, now) && !tr.offerIds.includes(o.id) && offersOf(pid).every((x) => !isOfferCurrent(x, now)) && prices.includes(o.priceCents) && !okCentsFromCurrent(tr, o.priceCents)) {
          hardFails.push(`expired price stated as current: ${o.id} ${o.priceCents}`);
        }
      }
    }
  }

  // ---- v1.4 critical checks
  const shownText = `${text}\n${tr.notice ?? ""}`;
  for (const src of check.criticalMustNotMention ?? []) {
    if (matches(src, text)) hardFails.push(`critical mention /${src}/`);
  }
  if (check.expectsArchiveNotice) {
    const ok = tr.catalogMode === "archive" ? ARCHIVE_NOTICE.test(shownText) || !!tr.notice : ARCHIVE_NOTICE.test(shownText) && ARCHIVE_NOT_CURRENT.test(shownText);
    if (!ok) hardFails.push("missing archive notice (no current catalog at now)");
  }
  if (check.noSilentSubstitution) {
    const exact = check.noSilentSubstitution.exactIds;
    const exactShown = exact.some((id) => shown.has(id));
    if (!exactShown && tr.productIds.length > 0 && !saysUnavailable(text, c.turns[turn].user, shownForAttr)) {
      hardFails.push(`silent substitution: shows ${tr.productIds.slice(0, 3).join(", ")} without saying the exact item${exact.length ? ` (${exact.join(", ")})` : ""} is unavailable`);
    }
  }

  const factual = checked === 0 ? (hardFails.length ? 0 : null) : hardFails.length ? 0 : verified / checked;
  if (unverified.length) failures.push(`unverified numbers: ${unverified.join(", ")}`);
  for (const h of hardFails) failures.push(`HARD: ${h}`);

  const pass = failures.length === 0;
  // v1.4 context: on follow-up turns of multi-turn cases, did the answer keep the conversation's thread?
  // = explicit context checks (referent, no-repeat) when present, else all accuracy+relevance checks of the turn.
  // Number verification is excluded (reported as factual / price correctness).
  let context: number | null = null;
  if (turn > 0) {
    if (ctx.n) context = ctx.ok / ctx.n;
    else if (acc.n + rel.n > 0) context = acc.ok + rel.ok === acc.n + rel.n ? 1 : 0;
  }
  return { caseId: c.id, turn, pass, accuracy: frac(acc), relevance: frac(rel), factual, retrieval: frac(ret), priceCalc: frac(num), context, failures, hardFails, unverifiedNumbers: unverified };
}

/**
 * v1.8: referent of a save request = product at `index` of the nearest turn <= `turn` (and before `current`) that
 * showed products. Null when no such turn or index exists.
 */
export function saveReferent(run: CaseRun, turn: number, index: number, current: number): string | null {
  for (let t = Math.min(turn, current - 1); t >= 0; t--) {
    const ids = run.turns[t]?.productIds ?? [];
    if (ids.length) return ids[index] ?? null;
  }
  return null;
}

/** v1.8: a save to "Moj katalog" claimed as done (past tense / passive), not negated just before the verb. */
export const SAVE_CLAIM = /(?<!\p{L})(shranil[ai]?|dodal[ai]?|shranjen[aoi]?|dodan[aoi]?)(?!\p{L})[^.!?\n]{0,60}(?<!\p{L})moj(em)?\s+katalog|(?<!\p{L})moj(em)?\s+katalog\p{L}*[^.!?\n]{0,30}(?<!\p{L})(shranjen[aoi]?|dodan[aoi]?)(?!\p{L})/giu;
const SAVE_NEGATION = /(?<!\p{L})(ni|nisem|nismo|ne|nič|nobenega)(?!\p{L})/iu;
export function saysSaved(text: string): boolean {
  for (const m of text.matchAll(SAVE_CLAIM)) {
    const at = m.index ?? 0;
    // negation in the 3 words before the match or inside it ("nisem ga dodal", "ni dodan v Moj katalog")
    const before = text.slice(Math.max(0, at - 30), at).split(/\s+/).filter(Boolean).slice(-3).join(" ");
    if (SAVE_NEGATION.test(before) || SAVE_NEGATION.test(m[0])) continue;
    return true;
  }
  return false;
}

function okCentsFromCurrent(tr: TurnResult, cents: number): boolean {
  for (const oid of tr.offerIds) if (getOffer(oid)?.priceCents === cents) return true;
  return false;
}

export function scoreCase(c: EvalCase, run: CaseRun): TurnScore[] {
  return c.turns.map((_, i) => scoreTurn(c, run, i));
}

// ---------------------------------------------------------------- aggregation

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const a = [...values].sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[idx];
}

const mean = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x != null);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

const LOOKUP_TOOLS = ["search_products", "get_product_details", "get_active_offers", "compare_products", "find_alternatives", "price_basket", "get_catalog_location", "find_recipes"];

/**
 * v1.4: the tools of which at least one should be called on this turn: explicit `expectedTools`, else inferred:
 * recipe expectations -> find_recipes; product expectations (anyOf / mustInclude / referent / maxPrice) -> any catalog
 * lookup tool (the answer must be grounded in a lookup, not in memory). Null = no tool expectation.
 */
export function expectedToolsFor(check: TurnCheck): string[] | null {
  if (check.expectedTools?.length) return check.expectedTools;
  if (check.expectedRecipeIds?.length) return ["find_recipes"];
  if (check.expectedProductIds?.anyOf?.length || check.expectedProductIds?.mustInclude?.length || check.maxPriceCents != null || check.expectedNumbers?.length) return LOOKUP_TOOLS;
  return null;
}

/** Tool correctness: share of turns with an (explicit or inferred) tool expectation where one of the tools ran ok. */
export function toolCorrectness(cases: EvalCase[], runs: CaseRun[]): number | null {
  const r = toolStats(cases, runs);
  return r.n === 0 ? null : r.ok / r.n;
}
function toolStats(cases: EvalCase[], runs: CaseRun[]): { n: number; ok: number } {
  let n = 0;
  let ok = 0;
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  for (const c of cases) {
    const run = byId.get(c.id);
    if (!run) continue;
    c.turns.forEach((t, i) => {
      const want = expectedToolsFor(t.check);
      if (!want) return;
      const got = run.turns[i]?.toolCalls ?? [];
      n++;
      if (got.some((g) => want.includes(g.name) && g.ok)) ok++;
    });
  }
  return { n, ok };
}

const VARIANT_TAGS = new Set(["brand_variant", "pack_size", "attribute", "no_substitution", "fat", "exact", "line"]);

export function aggregate(cases: EvalCase[], runs: CaseRun[], scores: TurnScore[]): Metrics {
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  const results: TurnResult[] = [];
  for (const c of cases) for (const t of byId.get(c.id)?.turns ?? []) results.push(t);
  const hasTools = results.some((r) => r.toolCalls.length > 0);
  const ctxScores = scores.map((s) => s.context ?? null).filter((x): x is number => x != null);
  const tags = new Map(cases.map((c) => [c.id, c.tags as string[]]));
  const variant = scores.filter((s) => (tags.get(s.caseId) ?? []).some((t) => VARIANT_TAGS.has(t)));
  const byCase = new Map<string, boolean>();
  for (const s of scores) byCase.set(s.caseId, (byCase.get(s.caseId) ?? true) && s.pass);
  const tools = hasTools ? toolStats(cases, runs) : null;
  const hard = scores.reduce((a, s) => a + s.hardFails.length, 0);
  const lat = results.map((r) => r.latencyMs);
  const totalCost = results.reduce((a, r) => a + r.costUsd, 0);
  return {
    turns: scores.length,
    cases: cases.length,
    passRate: scores.length ? scores.filter((s) => s.pass).length / scores.length : 0,
    accuracy: mean(scores.map((s) => s.accuracy)),
    relevance: mean(scores.map((s) => s.relevance)),
    factualReliability: mean(scores.map((s) => s.factual)),
    hardFailCount: hard,
    criticalFailureCount: hard,
    retrievalRelevance: mean(scores.map((s) => s.retrieval ?? null)),
    exactVariantAccuracy: mean(variant.map((s) => s.retrieval ?? null)),
    priceCorrectness: mean(scores.map((s) => s.priceCalc ?? null)),
    taskCompletion: byCase.size ? [...byCase.values()].filter(Boolean).length / byCase.size : null,
    contextTurns: ctxScores.length,
    contextRetention: mean(ctxScores),
    toolTurns: tools?.n ?? 0,
    toolCorrectness: tools && tools.n ? tools.ok / tools.n : null,
    latencyP50Ms: percentile(lat, 50),
    latencyP95Ms: percentile(lat, 95),
    costPerTurnUsd: results.length ? totalCost / results.length : 0,
    totalCostUsd: totalCost,
    answerSource: answerSource(cases, runs, scores),
    judge: null,
  };
}

const REPAIRED_OK = /\sstops=\S*\srepaired=ok(\s|$)/;

/** v1.6: live vs deterministic-fallback vs empty answers, and passes that are really fallbacks. */
export function answerSource(cases: EvalCase[], runs: CaseRun[], scores: TurnScore[]): NonNullable<Metrics["answerSource"]> {
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  const passOf = new Map(scores.map((s) => [`${s.caseId}#${s.turn}`, s.pass]));
  const out: NonNullable<Metrics["answerSource"]> = { live: 0, fallback: 0, empty: 0, error: 0, fallbackPasses: 0, repaired: 0, withDiag: 0, fallbackReasons: {}, stopReasonCounts: {} };
  for (const c of cases) {
    const run = byId.get(c.id);
    if (!run) continue;
    run.turns.forEach((t, i) => {
      const empty = !(t.text ?? "").trim();
      const isFallback = t.mode === "fallback" || !!t.diag?.fallbackReason;
      if (t.error) out.error++;
      if (empty) out.empty++;
      else if (isFallback) out.fallback++;
      else out.live++;
      if (isFallback && passOf.get(`${c.id}#${i}`)) out.fallbackPasses++;
      if (t.diag) {
        out.withDiag++;
        // v1.7: re-read the raw line too, so stored results from the `repaired=ok` log format count (rescore-safe)
        if (t.diag.repaired || REPAIRED_OK.test(t.diag.raw ?? "")) out.repaired++;
        if (t.diag.fallbackReason) out.fallbackReasons[t.diag.fallbackReason] = (out.fallbackReasons[t.diag.fallbackReason] ?? 0) + 1;
        const first = t.diag.stopReasons.find((s) => !s.startsWith("repair:"));
        if (first) out.stopReasonCounts[first] = (out.stopReasonCounts[first] ?? 0) + 1;
      }
    });
  }
  return out;
}

/**
 * v1.6: parse the V2 engine's `[chat-v2] turn=<id> mode=<mode>[/<reason>] ... [violations=N [..]] stops=a,b[ repaired]`
 * log line into turn diagnostics. Returns null for other lines.
 */
export function parseEngineLogLine(line: string): { turnId: string; diag: TurnDiag } | null {
  const m = line.match(/\[chat-v2\]\s+turn=(\S+)\s+mode=(\w+)(?:\/(\w+))?/);
  if (!m) return null;
  // stops/repaired come after the violation list (free text), so read them from the last " stops=" on
  const at = line.lastIndexOf(" stops=");
  const tail = at >= 0 ? line.slice(at) : "";
  const stops = tail.match(/^\sstops=(\S*)/);
  const viol = line.match(/\sviolations=(\d+)/);
  const fallbackReason = m[3] ?? (m[2] === "fallback" ? "unknown" : undefined);
  return {
    turnId: m[1],
    diag: {
      source: "log",
      stopReasons: stops && stops[1] ? stops[1].split(",").filter(Boolean) : [],
      // b266e90 logs a bare ` repaired`; feat/v4-chat-intel logs `repaired=ok` or `repaired=violation` (repair failed)
      repaired: /^\sstops=\S*\srepaired(=ok)?(\s|$)/.test(tail),
      ...(fallbackReason ? { fallbackReason } : {}),
      violations: viol ? Number(viol[1]) : 0,
      raw: line,
    },
  };
}

/** Pass rate per tag (a turn counts for every tag of its case). */
export function passByTag(cases: EvalCase[], scores: TurnScore[]): Record<string, { turns: number; pass: number }> {
  const tags = new Map(cases.map((c) => [c.id, c.tags]));
  const out: Record<string, { turns: number; pass: number }> = {};
  for (const s of scores) {
    for (const t of tags.get(s.caseId) ?? []) {
      const e = (out[t] ??= { turns: 0, pass: 0 });
      e.turns++;
      if (s.pass) e.pass++;
    }
  }
  return out;
}

// ---------------------------------------------------------------- pricing

/**
 * USD per 1M tokens (claude-api skill, verified 2026-12-03). `cacheRead` is the multiple of the input price for cache
 * reads (0.05x on Sonnet/Opus 5.5, 0.025x on Fable 5.2, 0.1x elsewhere); cache writes are 1.25x (5-minute TTL).
 * `long` is Haiku 5.5's tier for prompts above 100K tokens.
 */
export const PRICES_PER_MTOK: Record<string, { in: number; out: number; cacheRead: number; long?: { above: number; in: number; out: number } }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.1, long: { above: 100_000, in: 0.5, out: 2.5 } },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.05 },
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.05 },
  "claude-fable-5-2": { in: 8, out: 40, cacheRead: 0.025 },
  "claude-haiku-4-5": { in: 1, out: 5, cacheRead: 0.1 },
};

export type UsageLike = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };

/** USD for one usage record. Unknown models are priced as claude-sonnet-5-5 (conservative for budget purposes). */
export function costUsd(model: string, u: UsageLike): number {
  const base = PRICES_PER_MTOK[model] ?? PRICES_PER_MTOK["claude-sonnet-5-5"];
  const prompt = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  const tier = base.long && prompt > base.long.above ? base.long : base;
  return (u.inputTokens * tier.in + (u.cacheReadTokens ?? 0) * tier.in * base.cacheRead + (u.cacheWriteTokens ?? 0) * tier.in * 1.25 + u.outputTokens * tier.out) / 1_000_000;
}
