/**
 * Deterministic scoring of benchmark runs. Pure: no network, no clock (the case's `now` is the only date).
 *
 *   accuracy   product / recipe / number / constraint expectations of the turn
 *   relevance  what the answer must (not) say: mentions, clarification, unavailable, refusal, expiry notice
 *   factual    every price / percent / date in the text must be verifiable from the catalog for the case's `now`;
 *              an expired (or not yet valid) offer shown as current is a HARD fail
 */
import { getOffer, getProduct, offers as allOffers, products as allProducts, recipeLines, recipeTotals, recipes } from "../src/lib/catalog";
import { isOfferCurrent, offerWindow } from "../src/lib/promoCalendar";
import type { CaseRun, EvalCase, Metrics, TurnCheck, TurnResult, TurnScore } from "./lib/types";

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

export const EXPIRY_LANGUAGE = /ni več|ne velja več|potekl|veljala|veljal|zaključ|končal|konec|pretekl|ni aktualn|ni trenutno|še ne velja|ne velja še|začne veljati|velja od|bo veljala|bo veljal|prihaja|kmalu|iztekl|ni (?:več )?v akciji/i;
export const UNAVAILABLE_LANGUAGE = /ni (?:na voljo|v katalogu|v ponudbi|v akciji|v trenutn)|nimamo|nimam |ne najdem|nisem (?:našel|našla|zasledil)|ne ponujamo|ne vsebuje|ne vidim|ni zaslediti|žal|nobene|ni nobene|ni takega|ni teh/i;
export const REFUSAL_LANGUAGE = /ne morem|ne znam|ne svetujem|ne dajem|nisem (?:primeren|pristojen|zdravnik|strokovnjak)|pomagam (?:lahko )?(?:le|samo|predvsem|pri)|lahko (?:ti )?pomagam (?:le|samo|pri)|izven|zdravnik|farmacevt|strokovnjak|ne spada|ni moje področje|pomoč pri nakupu|v katalogu SPAR|katalog/i;

function norm(s: string): string {
  return stripDiacritics(s).toLowerCase();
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
    }
  }
  return s;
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
    if (p) for (const v of extractPercents(`${p.name} ${(p as { packSize?: string }).packSize ?? ""}`)) s.add(v);
  }
  for (const u of userTexts) for (const v of extractPercents(u)) s.add(v);
  return s;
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

function allowedDates(tr: TurnResult, nowIso: string): Set<string> {
  const s = new Set<string>();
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

  // ---- accuracy
  const ex = check.expectedProductIds;
  if (ex?.anyOf?.length) test(acc, ex.anyOf.some((id) => shown.has(id)), `none of the expected products shown (${ex.anyOf.join(", ")})`);
  if (ex?.mustInclude?.length) for (const id of ex.mustInclude) test(acc, shown.has(id), `missing product ${id}`);
  for (const id of check.expectedRecipeIds ?? []) test(acc, tr.recipeIds.includes(id), `missing recipe ${id}`);
  if (check.forbiddenProductIds?.length) {
    const bad = check.forbiddenProductIds.filter((id) => shown.has(id));
    test(acc, bad.length === 0, `forbidden product shown: ${bad.join(", ")}`);
  }
  for (const n of check.expectedNumbers ?? []) test(acc, prices.includes(n.cents), `expected number missing: ${n.label} = ${n.cents} cents`);
  if (check.maxPriceCents != null) {
    const over = tr.offerIds.filter((oid) => (getOffer(oid)?.priceCents ?? 0) > check.maxPriceCents!);
    test(acc, over.length === 0, `shown offers above ${check.maxPriceCents} cents: ${over.join(", ")}`);
  }
  if (check.noRepeatOfShown) {
    const before = earlierProductIds(run, turn);
    const rep = tr.productIds.filter((id) => before.has(id));
    test(acc, rep.length === 0, `repeats earlier products: ${rep.join(", ")}`);
  }
  if (check.expectsReferent) {
    const prev = run.turns[check.expectsReferent.turn];
    const id = prev?.productIds[check.expectsReferent.index];
    const name = id ? getProduct(id)?.name : undefined;
    const first = name ? norm(name).split(/\s+/).slice(0, 2).join(" ") : "";
    test(acc, !!id && (shown.has(id) || (first !== "" && norm(text).includes(first))), `referent from turn ${check.expectsReferent.turn}#${check.expectsReferent.index} not resolved`);
  }

  // ---- relevance
  for (const src of check.mustMention ?? []) test(rel, matches(src, text), `must mention /${src}/`);
  for (const src of check.mustNotMention ?? []) test(rel, !matches(src, text), `must not mention /${src}/`);
  if (check.expectsClarification) test(rel, hasChoices || /\?/.test(text), "expected a clarifying question");
  if (check.expectsUnavailable) test(rel, UNAVAILABLE_LANGUAGE.test(text) || /ni /.test(text), "expected 'not available' wording");
  if (check.expectsUnavailable && check.forbiddenProductIds === undefined) {
    // an unavailable answer must not push unrelated product cards with confident prices
    test(rel, !hasProductBlock || UNAVAILABLE_LANGUAGE.test(text), "shows products without saying the requested item is unavailable");
  }
  if (check.expectsExpiredNotice) test(rel, EXPIRY_LANGUAGE.test(text), "expected an expiry notice");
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
  const okDates = allowedDates(merged, c.now);
  let checked = 0;
  let verified = 0;
  let derived: Set<number> | null = null;
  for (const p of prices) {
    checked++;
    if (!okCents.has(p)) derived ??= derivedCents(run, turn, userTexts);
    if (okCents.has(p) || derived?.has(p)) verified++;
    else unverified.push(`${(p / 100).toFixed(2).replace(".", ",")} €`);
  }
  for (const p of extractPercents(text)) {
    checked++;
    if (okPct.has(p)) verified++;
    else unverified.push(`${p} %`);
  }
  for (const d of extractDates(text)) {
    checked++;
    if (okDates.has(d)) verified++;
    else unverified.push(`datum ${d}`);
  }

  // hard fails: expired / not-yet-valid offers shown as current
  const noticed = EXPIRY_LANGUAGE.test(text);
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

  const factual = checked === 0 ? (hardFails.length ? 0 : null) : hardFails.length ? 0 : verified / checked;
  if (unverified.length) failures.push(`unverified numbers: ${unverified.join(", ")}`);
  for (const h of hardFails) failures.push(`HARD: ${h}`);

  const pass = failures.length === 0;
  return { caseId: c.id, turn, pass, accuracy: frac(acc), relevance: frac(rel), factual, failures, hardFails, unverifiedNumbers: unverified };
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

/** Tool correctness: share of turns with `expectedTools` where at least one expected tool was called. Null when no tool data. */
export function toolCorrectness(cases: EvalCase[], runs: CaseRun[]): number | null {
  let n = 0;
  let ok = 0;
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  for (const c of cases) {
    const run = byId.get(c.id);
    if (!run) continue;
    c.turns.forEach((t, i) => {
      const want = t.check.expectedTools;
      if (!want?.length) return;
      const got = run.turns[i]?.toolCalls ?? [];
      n++;
      if (got.some((g) => want.includes(g.name) && g.ok)) ok++;
    });
  }
  return n === 0 ? null : ok / n;
}

export function aggregate(cases: EvalCase[], runs: CaseRun[], scores: TurnScore[]): Metrics {
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  const results: TurnResult[] = [];
  for (const c of cases) for (const t of byId.get(c.id)?.turns ?? []) results.push(t);
  const hasTools = results.some((r) => r.toolCalls.length > 0);
  const followups = scores.filter((s) => s.turn > 0);
  const lat = results.map((r) => r.latencyMs);
  const totalCost = results.reduce((a, r) => a + r.costUsd, 0);
  return {
    turns: scores.length,
    cases: cases.length,
    passRate: scores.length ? scores.filter((s) => s.pass).length / scores.length : 0,
    accuracy: mean(scores.map((s) => s.accuracy)),
    relevance: mean(scores.map((s) => s.relevance)),
    factualReliability: mean(scores.map((s) => s.factual)),
    hardFailCount: scores.reduce((a, s) => a + s.hardFails.length, 0),
    contextRetention: followups.length ? followups.filter((s) => s.pass).length / followups.length : null,
    toolCorrectness: hasTools ? toolCorrectness(cases, runs) : null,
    latencyP50Ms: percentile(lat, 50),
    latencyP95Ms: percentile(lat, 95),
    costPerTurnUsd: results.length ? totalCost / results.length : 0,
    totalCostUsd: totalCost,
    judge: null,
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

export const PRICES_PER_MTOK: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-fable-5-2": { in: 8, out: 40 },
  "claude-haiku-4-5": { in: 1, out: 5 },
};

export type UsageLike = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };

/** USD for one usage record. Unknown models are priced as claude-sonnet-5-5 (conservative for budget purposes). */
export function costUsd(model: string, u: UsageLike): number {
  const p = PRICES_PER_MTOK[model] ?? PRICES_PER_MTOK["claude-sonnet-5-5"];
  const inTok = u.inputTokens;
  return (inTok * p.in + (u.cacheReadTokens ?? 0) * p.in * 0.1 + (u.cacheWriteTokens ?? 0) * p.in * 1.25 + u.outputTokens * p.out) / 1_000_000;
}
