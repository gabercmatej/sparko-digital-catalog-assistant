/**
 * C4 — sentence validator. Extracts every checkable number from one Slovenian sentence and checks it against the
 * turn ledger. Only formatting is tolerated ("1,99 €" = "1.99 EUR" = "199 centov"); the value itself must match a
 * fact exactly (percent: ±0.5 for rounding). Unchecked: bare numbers without a unit, ordinals, years on their own.
 */
import { getOffer, getProduct, getRecipe } from "@/lib/catalog";
import { foldWords, nameTokens, wordMatches } from "./blocks";
import type { TurnLedger } from "./ledger";

export type ClaimKind = "money" | "percent" | "date" | "quantity" | "count" | "page" | "catalog" | "currentness";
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
  moneyBare: /(?<!\p{L})(?:cena|cene|ceni|ceno|stane\w*|stal\w*|za|skupaj|znaša|znasa|znese\w*)\s*:?\s*(?:le\s+|samo\s+|pa\s+|je\s+|le\s+še\s+)?(\d{1,4}),(\d{2})(?!\d)(?!\s*(?:lit|kil|gram|dec|mili|cent|kos|%|odst|procent|krat|x\b))/giu,
  moneyBefore: new RegExp(String.raw`€\s*(${NUM})(?:[,.](\d{1,2})(?!\d))?`, "gu"),
  cents: /(?<![\d,.])(\d+)\s*(?:centov|centa|centi|cente|cent)\b/giu,
  percent: /(?<![\d,.])(\d+(?:[.,]\d+)?)\s*(?:%|odstot\w*|procent\w*)/giu,
  isoDate: /\b(\d{4})-(\d{2})-(\d{2})\b/g,
  numDate: /(?<![\d,.])(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4})\b)?/g,
  wordDate: /(?<![\d,.])(\d{1,2})\.\s*(januar\w*|februar\w*|mare?c\w*|april\w*|maj\w*|junij\w*|julij\w*|avgust\w*|septemb\w*|oktob\w*|novemb\w*|decemb\w*)(?:\s+(\d{4})\b)?/giu,
  quantity: /(?<![\d,.])(\d+(?:[.,]\d+)?)\s*(kg|dag|g|ml|cl|dl|l|kos(?:ov|a|i)?)(?![\p{L}\d])/giu,
  count: /(?<![\d,.])(\d+)\s+(izdel\w*|ponudb\w*|artikl\w*|zadet\w*|katalog\w*|letak\w*|možnost\w*|moznost\w*)/giu,
  page: /\bstran(?:i|eh|ema)?\s+(\d{1,3})\b|(?<![\d,.])(\d{1,3})\.\s*stran\w*/giu,
};

const pad = (n: number) => String(n).padStart(2, "0");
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
  take(RE.numDate, (m) => {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) return null;
    return { kind: "date", raw: m[0].trim(), value: m[3] ? `${m[3]}-${pad(month)}-${pad(day)}` : `--${pad(month)}-${pad(day)}` };
  });
  take(RE.quantity, (m) => ({ kind: "quantity", raw: m[0], value: Number(m[1].replace(",", ".")), unit: m[2].toLowerCase() }));
  // Bare amounts after quantities ("za 0,5 l" is a quantity) and percents ("za 3,5 %") were masked.
  take(RE.moneyBare, (m) => ({ kind: "money", raw: m[0].trim(), value: Number(m[1]) * 100 + Number(m[2]) }));
  take(RE.count, (m) => ({ kind: "count", raw: m[0], value: Number(m[1]) }));
  take(RE.page, (m) => ({ kind: "page", raw: m[0], value: m[1] ?? m[2] }));
  return claims;
}

/** Violations of one sentence (empty = the sentence may be released). */
export function validateSentence(sentence: string, ledger: TurnLedger): Violation[] {
  const out: Violation[] = [];
  const claims = extractClaims(sentence);
  const mentions = claims.some((c) => c.kind === "money") ? productMentions(sentence, ledger) : [];
  for (const c of claims) {
    switch (c.kind) {
      case "money": {
        const reason = moneyViolation(c, mentions, ledger);
        if (reason) out.push({ ...c, reason });
        break;
      }
      case "percent":
        if (!ledger.hasPercent(c.value as number)) out.push({ ...c, reason: "odstotek ni v rezultatih orodij" });
        break;
      case "date":
        if (!ledger.hasDate(c.value as string)) out.push({ ...c, reason: "datum ni v rezultatih orodij" });
        break;
      case "quantity":
        if (!ledger.hasQuantity(c.value as number, c.unit ?? "")) out.push({ ...c, reason: "količina ni v rezultatih orodij" });
        break;
      case "count":
        if (!ledger.hasCount(c.value as number)) out.push({ ...c, reason: "število ni v rezultatih orodij" });
        break;
      case "page":
        if (!ledger.hasPage(String(c.value))) out.push({ ...c, reason: "stran ni v rezultatih orodij" });
        break;
      case "catalog":
        if (!ledger.hasCatalogCode(String(c.value))) out.push({ ...c, reason: "katalog ni med znanimi katalogi" });
        break;
    }
  }
  if (ledger.catalogMode === "archive") {
    const w = archiveCurrentness(sentence);
    if (w) out.push({ kind: "currentness", raw: w, value: w, reason: "arhivska ponudba ne velja več – ne piši, da je trenutna / v akciji zdaj" });
  }
  return out;
}

// ---------------------------------------------------------------- archive mode

/** Words that place a claim in the present ("trenutno", "ta teden", "danes", "zdaj", "aktualno"). */
const CURRENT_RE = /(?<![\p{L}\d])(trenutn\p{L}*|ta\s+teden|ta\s+vikend|danes|dana[sš]nj\p{L}*|zdaj|sedaj|aktualn\p{L}*|ta\s+hip)(?![\p{L}\d])/iu;
/** Words that make it an offer / price claim. */
const OFFER_RE = /(?<![\p{L}\d])(akcij\p{L}*|ponudb\p{L}*|ponuja\p{L}*|popust\p{L}*|zni[zž]an\p{L}*|prodaj\p{L}*|stane|stanej\p{L}*|stal\p{L}*|cen[aeiou]?|cenej\p{L}*|velja\p{L}*|na\s+voljo|kupi\p{L}*|dobi[sš]\p{L}*)(?![\p{L}\d])|€|%/iu;
/** A negation makes it the honest archive statement ("trenutno ni veljavnega kataloga", "cene niso več aktualne"). */
const NEGATION_RE = /(?<![\p{L}\d])(ni|niso|nima|nimajo|ne\s+velja\p{L}*|nobe\p{L}*|ne\s+obstaja\p{L}*)(?![\p{L}\d])/iu;

/**
 * Archive mode: every price comes from an expired catalog, so a sentence that presents an offer / price as current
 * ("trenutno je v akciji", "ta teden stane 1,99 €", "danes dobiš …") is false. Returns the offending word, else null.
 * A negated sentence is the honest statement and passes.
 */
export function archiveCurrentness(sentence: string): string | null {
  const cur = CURRENT_RE.exec(sentence);
  if (!cur) return null;
  if (!OFFER_RE.test(sentence)) return null;
  if (NEGATION_RE.test(sentence)) return null;
  return cur[0];
}

// ---------------------------------------------------------------- price ↔ product binding

/** A product named in the sentence: where its name starts and ends (character indexes), how many name words matched. */
type Mention = { productId: string; index: number; end: number; hits: number };

/**
 * Products of this turn's ledger (with price facts) named in the sentence: ≥ min(2, name tokens) significant name
 * words within a short window. Same matching as the auto product cards (blocks.ts).
 */
function productMentions(sentence: string, ledger: TurnLedger): Mention[] {
  const words = [...sentence.matchAll(/[\p{L}\d]+/gu)].map((m) => ({ w: foldWords(m[0]).join(""), index: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  if (!words.length) return [];
  const out: Mention[] = [];
  for (const productId of ledger.pricedProductIds()) {
    const tokens = nameTokens(getProduct(productId)?.name ?? "");
    if (!tokens.length) continue;
    const need = Math.min(2, tokens.length);
    for (let i = 0; i < words.length; i++) {
      if (!tokens.some((t) => wordMatches(words[i].w, t))) continue;
      const hit = new Set<string>();
      let end = words[i].end;
      for (let j = i; j < Math.min(words.length, i + 7); j++) {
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
      }
    }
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
function boundProducts(c: Claim, mentions: Mention[]): string[] {
  const at = c.index ?? 0;
  const before = mentions.filter((m) => m.index < at);
  const pick = before.length ? Math.max(...before.map((m) => m.index)) : Math.min(...mentions.filter((m) => m.index > at).map((m) => m.index));
  if (!Number.isFinite(pick)) return [];
  const nearest = mentions.filter((m) => m.index === pick);
  const from = Math.min(...nearest.map((m) => m.index));
  const to = Math.max(...nearest.map((m) => m.end));
  // Only names that start before the claim can overlap a name before it (a list line binds to its own name).
  const cluster = mentions.filter((m) => m.index < to && m.end > from && (pick < at ? m.index < at : true));
  const best = Math.max(...cluster.map((m) => m.hits));
  return [...new Set(cluster.filter((m) => m.hits === best).map((m) => m.productId))];
}

function moneyViolation(c: Claim, mentions: Mention[], ledger: TurnLedger): string | null {
  const cents = c.value as number;
  if (cents < 0 || !ledger.hasMoney(cents)) return "znesek ni v rezultatih orodij";
  // A total / budget belongs to no single product.
  if (ledger.isTotal(cents)) return null;
  const bound = boundProducts(c, mentions);
  // A price belongs only to its own product: "Jogurt X stane <price of mleko Y>" is a swap.
  const owners = bound.length ? bound.filter((id) => ledger.isPriceOf(id, cents)) : ledger.pricedProductIds().filter((id) => ledger.isPriceOf(id, cents));
  if (bound.length && !owners.length) return "cena ne pripada izdelku";
  // »Cenejše«: a price in the text must belong to a product below the ceiling (or the reference itself).
  if (ledger.ceilingCents() !== null && owners.length && !owners.some((id) => ledger.cheaperThanCeiling(id))) return "izdelek ni cenejši";
  return null;
}

/** Validate a whole text (used by the repair path and tests). */
export function validateText(text: string, ledger: TurnLedger): Violation[] {
  return splitSentences(text).flatMap((s) => validateSentence(s, ledger));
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
