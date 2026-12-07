/**
 * S7 core pipeline: the answer validator (C2 / C3). Every number in the answer must come from this turn:
 *
 * - money must equal a price or total fact of this turn, or an amount the user stated;
 * - the first amount after an aggregate word ("skupaj", "ostane", "na osebo", "razlika", …) must be a calculated
 *   total (never a single price passed off as a sum);
 * - percentages and quantities must match a fact, a number in a shown product name, or a number the user stated;
 * - dates must be a date fact, today, or a date the user stated;
 * - "added / removed / replaced …" needs an applied receipt of that op in this turn; a Moj katalog save is never
 *   claimed as done (it stays requested until the client confirms);
 * - no stock, allergen, nutrition or "we do not sell" claims (the only absence claim is "not in the supplied
 *   catalogs").
 *
 * Product names are blanked before numbers are read, so "Mleko 3,5 % 1 l" never counts as an amount.
 * No regular expressions (C8): the scanners in ./text read characters.
 */
import type { ListOpKind } from "../contracts";
import type { FactLedger } from "./facts";
import { dateKey, fold, isLetter, scanDates, scanNumbers, splitSentences, words, type NumberToken } from "./text";

export type AmountKind = "money" | "percent" | "quantity" | "date" | "number";
export type AmountTrace = { raw: string; kind: AmountKind; factId: string | null; source: "fact" | "user" | "name" | "bare" | "none" };
export type Violation = { sentence: string; reason: string };
export type ValidationResult = { violations: Violation[]; amounts: AmountTrace[]; factIds: string[] };

const QUANTITY_UNITS = new Set(["g", "kg", "dag", "mg", "ml", "l", "dl", "cl", "kos", "kosa", "kosov", "kosi", "pakiranje", "pakiranja", "pakiranj", "pakiranji", "x", "jajc", "rezin"]);
const AGGREGATE_WORDS = ["skupaj", "ostane", "preostane", "na osebo", "razlika", "prihranek", "prihranite", "prihranili", "ceneje za", "drazje za", "presega", "presegli"];
const FORBIDDEN = ["na zalogi", "razprodan", "kalorij", "kcal", "alergen", "ne prodaja", "ni v ponudbi", "nimamo", "ne prodajamo"];
const SAVE_WORDS = ["shranil", "shranila", "shranjen", "shranjeno", "shranjena", "shranjeni"];
const NEGATIONS = new Set(["ne", "nisem", "ni", "nisi", "nismo", "niste", "nisva", "nista", "nobenega"]);

/** Past-tense action claims → the list ops that make them true. */
const ACTION_WORDS: [string, ListOpKind[]][] = [
  ["dodal", ["add", "set_quantity"]],
  ["dodan", ["add", "set_quantity"]],
  ["odstranil", ["remove", "clear"]],
  ["odstranjen", ["remove", "clear"]],
  ["izbrisal", ["remove", "clear"]],
  ["pobrisal", ["remove", "clear"]],
  ["zamenjal", ["replace"]],
  ["zamenjan", ["replace"]],
  ["nastavil", ["set_quantity"]],
  ["oznacil", ["mark_have"]],
  ["razveljavil", ["undo"]],
  ["izpraznil", ["clear"]],
];

/** Lower case, diacritics removed, one output char per input UTF-16 unit (positions stay aligned with the input). */
function foldSameLength(text: string): string {
  let out = "";
  for (const ch of text) {
    const base = ch.normalize("NFD")[0] ?? ch;
    const lower = base.toLowerCase();
    const piece = lower.length === ch.length ? lower : ch;
    out += piece;
  }
  return out;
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

function isMoney(n: NumberToken): boolean {
  if (n.unit === "€" || n.euroBefore) return true;
  if (n.unit.startsWith("eur") || n.unit.startsWith("evr") || n.unit.startsWith("cent")) return true;
  if (QUANTITY_UNITS.has(n.unit) || n.unit === "%") return false;
  return n.decimals === 2 && n.raw.includes(",");
}

function moneyCents(n: NumberToken): number {
  return n.unit.startsWith("cent") ? Math.round(n.value) : n.cents;
}

export type ValidateOptions = { ledger: FactLedger; appliedOps: ReadonlySet<ListOpKind> };

export function validateAnswer(text: string, opts: ValidateOptions): ValidationResult {
  const { ledger, appliedOps } = opts;
  const priceIds = new Map<number, string>();
  const totalIds = new Map<number, string>();
  const percentIds = new Map<number, string>();
  const quantityIds = new Map<number, string>();
  const dateIds = new Map<string, string>();
  for (const f of ledger.facts) {
    if (f.kind === "price" && !priceIds.has(f.cents)) priceIds.set(f.cents, f.id);
    if (f.kind === "total" && !totalIds.has(Math.abs(f.cents))) totalIds.set(Math.abs(f.cents), f.id);
    if (f.kind === "percent" && !percentIds.has(f.value)) percentIds.set(f.value, f.id);
    if (f.kind === "quantity" && !quantityIds.has(f.amount)) quantityIds.set(f.amount, f.id);
    if (f.kind === "count" && !quantityIds.has(f.value)) quantityIds.set(f.value, f.id);
    if (f.kind === "date") {
      const [y, m, d] = f.iso.split("-");
      dateIds.set(`${m}-${d}`, f.id);
      dateIds.set(`${y}-${m}-${d}`, f.id);
    }
  }
  const nameNumbers = ledger.nameNumbers();
  const violations: Violation[] = [];
  const amounts: AmountTrace[] = [];
  const used = new Set<string>();
  const trace = (raw: string, kind: AmountKind, factId: string | null, source: AmountTrace["source"]) => {
    amounts.push({ raw, kind, factId, source });
    if (factId) used.add(factId);
  };

  for (const sent of splitSentences(text)) {
    const sentence = sent.text.trim();
    const bad = (reason: string) => violations.push({ sentence, reason });
    const folded = fold(sentence);
    const ws = words(sentence);

    for (const phrase of FORBIDDEN) if (folded.includes(phrase)) bad(`unsupported claim: ${phrase}`);
    if (SAVE_WORDS.some((w) => ws.some((x) => x.startsWith(w)))) bad("a Moj katalog save is claimed as done");
    if (folded.includes("moj katalog") && ws.some((x) => x.startsWith("dodal") || x.startsWith("dodan"))) bad("a Moj katalog save is claimed as done");
    else
      ws.forEach((w, i) => {
        const hit = ACTION_WORDS.find(([stem]) => w.startsWith(stem));
        if (!hit) return;
        if (ws.slice(Math.max(0, i - 2), i).some((x) => NEGATIONS.has(x))) return;
        if (!hit[1].some((op) => appliedOps.has(op))) bad(`action claimed without an applied receipt: ${w}`);
      });

    const body = blankNames(sentence, ledger.names.values());
    const dates = scanDates(body);
    const inDate = (n: NumberToken) => dates.some((d) => n.start >= d.start && n.end <= d.end);
    for (const d of dates) {
      const key = dateKey(d.day, d.month);
      const id = d.year !== null ? dateIds.get(`${d.year}-${key}`) : dateIds.get(key);
      const raw = body.slice(d.start, d.end);
      if (id) trace(raw, "date", id, "fact");
      else if (ledger.userDates.has(key)) trace(raw, "date", null, "user");
      else {
        trace(raw, "date", null, "none");
        bad(`date not from a tool: ${raw}`);
      }
    }

    const numbers = scanNumbers(body).filter((n) => !inDate(n) && !isLetter(body[n.start - 1]));
    const lowBody = foldSameLength(body);
    const aggregateAt = AGGREGATE_WORDS.map((w) => lowBody.indexOf(w)).filter((i) => i >= 0);
    const aggregateChecked = new Set<NumberToken>();
    for (const at of aggregateAt) {
      const first = numbers.find((n) => n.start > at && isMoney(n));
      if (first) aggregateChecked.add(first);
    }

    for (const n of numbers) {
      if (isMoney(n)) {
        const c = moneyCents(n);
        const totalId = totalIds.get(c);
        const priceId = priceIds.get(c);
        if (aggregateChecked.has(n)) {
          if (totalId) trace(n.raw, "money", totalId, "fact");
          else if (ledger.userCents.has(c)) trace(n.raw, "money", null, "user");
          else {
            trace(n.raw, "money", null, "none");
            bad(`aggregate amount is not a calculated total: ${n.raw}`);
          }
          continue;
        }
        if (priceId || totalId) trace(n.raw, "money", (priceId ?? totalId)!, "fact");
        else if (ledger.userCents.has(c)) trace(n.raw, "money", null, "user");
        else {
          trace(n.raw, "money", null, "none");
          bad(`amount not from a tool: ${n.raw}`);
        }
        continue;
      }
      if (n.unit === "%") {
        const id = percentIds.get(n.value);
        if (id) trace(n.raw, "percent", id, "fact");
        else if (nameNumbers.has(n.value)) trace(n.raw, "percent", null, "name");
        else if (ledger.userNumbers.has(n.value)) trace(n.raw, "percent", null, "user");
        else {
          trace(n.raw, "percent", null, "none");
          bad(`percentage not from a tool: ${n.raw}`);
        }
        continue;
      }
      if (QUANTITY_UNITS.has(n.unit) || n.decimals > 0) {
        const id = quantityIds.get(n.value);
        if (id) trace(n.raw, "quantity", id, "fact");
        else if (nameNumbers.has(n.value)) trace(n.raw, "quantity", null, "name");
        else if (ledger.userNumbers.has(n.value)) trace(n.raw, "quantity", null, "user");
        else {
          trace(n.raw, "quantity", null, "none");
          bad(`quantity not from a tool: ${n.raw} ${n.unit}`.trim());
        }
        continue;
      }
      trace(n.raw, "number", null, "bare");
    }
  }
  return { violations, amounts, factIds: [...used] };
}

/** Removes the sentences that carry a violation (the rest of the answer stays). */
export function dropViolatingSentences(text: string, violations: readonly Violation[]): string {
  const bad = new Set(violations.map((v) => v.sentence));
  return splitSentences(text)
    .filter((s) => !bad.has(s.text.trim()))
    .map((s) => s.text)
    .join("")
    .trim();
}
