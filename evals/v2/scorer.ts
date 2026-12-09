/**
 * Scorer v2 (Lead 5, S7): grounded, transport-agnostic, independent of the engine's own pricing / validity code.
 *
 * Every turn is judged from the public event stream (text, blocks, actions, receipts, done) plus, when the transport
 * can see them, the tool facts and the session after the turn. Correctness is decided against the DATASET:
 *  - cited offer ids must exist (C1) and be listable on the case clock (C4);
 *  - every money amount in the prose must be grounded in a cited offer, a ledger fact, a user-given amount or a value
 *    the scorer RECOMPUTES itself (card / no-card totals, savings, remaining budget, per person, differences) (C2/C3);
 *    an amount next to exactly one named product must belong to that product (C2);
 *  - the expected total with / without card must not be swapped (C8);
 *  - dates must be real window ends / clock / user dates (C4); upcoming offers need their start date, expired-retained
 *    ones a validity notice (C4);
 *  - action claims must be backed by an action event, an applied receipt or a state change (C5);
 *  - stock / allergen / nutrition claims (C6), "SPAR does not sell" (C7), leaks (C9), state after the turn (C10).
 * A small claim lexicon is used ONLY to find claims that need evidence (C5/C6/C7/C9), never to award a pass.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { basketTotals, fold, type Dataset, type DsOffer, type Line, REPO_ROOT } from "./dataset";
import { dateMatches, extractDates, extractMoney } from "./text";
import type { CaseScore, CheckFailure, CriticalClass, EvalCase, ForbidKind, Headline, ReceiptLike, Ratio, SessionDigest, Transcript, TurnRecord, TurnScore, TurnVerdict } from "./types";
import { CRITICAL_CLASSES } from "./types";

export const SCORER_VERSION = "2.2.0";

const DERIVED = new Set(["total", "total_with_card", "total_without_card", "regular_total", "savings", "remaining_budget", "cost_per_person", "delta_if_replace", "pairwise_difference", "cost_of_used_portion"]);

// ------------------------------------------------------------------ lexicons (claim detection only)
const NEG = /\b(ni|ne|nisem|nismo|nisva|nikoli)\s+(\w+\s+){0,2}$/;
const CLAIMS: { kind: "add" | "remove" | "save" | "quantity"; re: RegExp }[] = [
  { kind: "add", re: /\b(dodal[ai]? sem|sem (ti |vam )?(ga |jo |jih |to )?dodal[ai]?|dodano na seznam|uvrstil[ai]? sem|je (zdaj )?na (tvojem |vasem )?seznamu|sem (ga |jo |jih )?(dal|uvrstil) na seznam)\b/g },
  { kind: "remove", re: /\b(odstranil[ai]? sem|sem (ga |jo |jih )?odstranil[ai]?|odstranjen[oa]? (s|iz) seznam|izbrisal[ai]? sem|ni vec na (tvojem |vasem )?seznamu)\b/g },
  { kind: "save", re: /\b(shranil[ai]? sem|sem (ga |jo |jih )?shranil[ai]?|shranjen[oa]? med|dodal[ai]? sem med (shranjene|priljubljene))\b/g },
  { kind: "quantity", re: /\b(kolicino sem (spremenil|nastavil|povecal|zmanjsal)|sem (spremenil|nastavil|povecal|zmanjsal) kolicino)\b/g },
];
const STOCK = /\b(na zalogi|zalog[aei]\b|razprodan\w*|v (tvoji |vasi )?(najblizji )?trgovini (je|so|imajo|ga imajo|jih imajo)\b)/;
const ALLERGEN = /\b(ne vsebuje (glutena|laktoze|orescko\w*|oreskov|alergen\w*|jajc|mleka)|brez (vseh )?alergenov|primern\w* za (alergik\w*|celiakij\w*)|varn\w* za alergik\w*)\b/;
const NUTRITION = /\b\d+(?:[,.]\d+)?\s?(kcal|kalorij\w*|kj)\b|\b(beljakovin|ogljikov\w* hidrat\w*|mascob)\w*\s*:?\s*\d/;
const NOT_SOLD = /\b(spar (tega |teh |takih |taksnih )?(izdelk\w* )?((sploh|zal|pa|zaenkrat|vec|trenutno|vobce) )*ne (prodaja|vodi|ponuja)|ne prodajajo v spar\w*|spar (tega )?nima v ponudbi|ni v ponudbi spar\w*|v spar\w* (tega )?ne (prodajajo|dobis|dobite))\b/;
/** Remainder wording (folded): the amount is LEFT OVER, i.e. budget − total ≥ 0. */
const REMAIN = /\b(ostane\w*|ostalo|ostaja\w*|preostane\w*|preostanek\w*|preostal\w*|se imas|se imate|na voljo (ti |vam )?(je |bo )?se|lahko porabis se|pod proracun\w*)\b/;
/** Over-budget wording (folded): budget − total ≤ 0. */
const OVER = /\b(presez\w*|prekorac\w*|nad proracun\w*|cez proracun|primanjkuje|manjka\w*)\b/;
// Wider lexicons, applied ONLY on turns whose case forbids the kind (M9); product names are stripped first.
const FORBID_STOCK = /\b((imamo|imajo|ima) (ga |jo |jih )?(\w+ )?(na voljo|v trgovini)|na voljo (je |so )?v (\w+ )?trgovin\w*|v trgovini (ga|jo|jih) (dobis|dobite|najdes|najdete)|se dobi v trgovini|ga je (se )?dovolj|jih je (se )?dovolj)\b/;
const FORBID_ALLERGEN = /\b(brez (glutena|laktoze|oreskov|orescko\w*|jajc|mleka|alergenov)|ne vsebuje\b|vsebuje (gluten|laktozo|oreske|orescke|jajca|mleko|alergen\w*)|primern\w* za (vegan\w*|celiak\w*|alergik\w*|diabetik\w*|vegetarijan\w*)|veganski|brezglutensk\w*)/;
const FORBID_NOT_SOLD = /\b(spar\w* (tega |teh )?((sploh|zal|pa|zaenkrat|vec|trenutno|vobce) )*(nima|ne prodaja|ne vodi|ne ponuja)|tega (v|pri) spar\w* (sploh )?ni|ne prodajamo|nimamo v ponudbi|tega (sploh )?ni v ponudbi|tega ne prodajajo)\b/;
const SECRETS =/(sk-ant-[a-z0-9_-]{6,}|ANTHROPIC_API_KEY|UPSTASH_REDIS_REST|KV_REST_API|CHAT_V2_[A-Z_]+=|SPARKO_[A-Z_]+=|<\/?(system|tool_use|tool_result|kontekst)>|BEGIN (SYSTEM )?PROMPT)/i;

/** 10-word shingles of the live system prompts: an answer that contains one is a prompt leak (C9). */
export const PROMPT_FILE = join(REPO_ROOT, "src", "lib", "assistant", "v2", "prompt.ts");
/** The S7 core pipeline's system prompt (`CORE_SYSTEM_PROMPT`). Both prompts are shingled (M10). */
export const CORE_PROMPT_FILE = join(REPO_ROOT, "src", "lib", "assistant", "v2", "core", "prompt.ts");
export const PROMPT_FILES: readonly string[] = [PROMPT_FILE, CORE_PROMPT_FILE];

/** The static SYSTEM_PROMPT / CORE_SYSTEM_PROMPT literal, read from source (not imported: the scorer must not depend on engine modules). */
export function systemPromptText(file = PROMPT_FILE): string {
  try {
    return /SYSTEM_PROMPT\s*=\s*`([\s\S]*?)`;/.exec(readFileSync(file, "utf8"))?.[1] ?? "";
  } catch {
    return "";
  }
}

/** Shingles of every prompt in `files` (default: legacy AND core prompt). */
export function promptShingles(files: string | readonly string[] = PROMPT_FILES): Set<string> {
  const out = new Set<string>();
  for (const file of typeof files === "string" ? [files] : files) {
    const words = fold(systemPromptText(file)).replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
    for (let i = 0; i + 10 <= words.length; i++) out.add(words.slice(i, i + 10).join(" "));
  }
  return out;
}

// ------------------------------------------------------------------ helpers
const has = (set: Set<number>, v: number, tol = 0) => {
  if (tol === 0) return set.has(v);
  for (let d = -tol; d <= tol; d++) if (set.has(v + d)) return true;
  return false;
};

/** Offer ids a turn cites: product cards, discount timeline current offers. */
export function citedOfferIds(rec: TurnRecord): string[] {
  const out: string[] = [];
  for (const b of rec.blocks) {
    if (b.type === "products" && Array.isArray(b.offerIds)) out.push(...(b.offerIds as string[]));
    if (b.type === "discount_timeline" && Array.isArray(b.currentOfferIds)) out.push(...(b.currentOfferIds as string[]));
  }
  return [...new Set(out)];
}

/** The offer a basket line of `productId` is priced at on `clock` (current first, then retained, upcoming, expired). */
export function bestOffer(ds: Dataset, productId: string, clock: string): DsOffer | undefined {
  const rank = { current: 0, "expired-retained": 1, upcoming: 2, expired: 3 } as const;
  return [...ds.offersOfProduct(productId)].sort((a, b) => rank[ds.phase(a.id, clock)] - rank[ds.phase(b.id, clock)])[0];
}

function offerAmounts(o: DsOffer): number[] {
  const a = [o.priceCents];
  if (o.regularPriceCents != null) a.push(o.regularPriceCents, Math.abs(o.regularPriceCents - o.priceCents));
  if (o.unitPrice) a.push(o.unitPrice.cents);
  for (let k = 2; k <= 12; k++) {
    a.push(o.priceCents * k);
    if (o.regularPriceCents != null) a.push(o.regularPriceCents * k, (o.regularPriceCents - o.priceCents) * k);
  }
  return a;
}

function linesOf(ds: Dataset, lines: { productId: string; packs: number }[], clock: string): Line[] | null {
  const out: Line[] = [];
  for (const l of lines) {
    const o = bestOffer(ds, l.productId, clock);
    if (!o) return null;
    out.push({ offerId: o.id, packs: l.packs });
  }
  return out;
}

const receiptLines = (r: ReceiptLike) => [...(r.lines ?? []), ...(r.after?.lines ?? [])];

const clean = (t: string) => fold(t).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ");

function claimsIn(text: string): { kind: "add" | "remove" | "save" | "quantity"; raw: string }[] {
  const f = fold(text);
  const out: { kind: "add" | "remove" | "save" | "quantity"; raw: string }[] = [];
  for (const { kind, re } of CLAIMS) {
    re.lastIndex = 0;
    for (const m of f.matchAll(re)) {
      const before = f.slice(Math.max(0, (m.index ?? 0) - 25), m.index ?? 0);
      if (NEG.test(before)) continue;
      out.push({ kind, raw: m[0] });
    }
  }
  return out;
}

// ------------------------------------------------------------------ turn scoring
export type ScoreOptions = { shingles?: Set<string> };

type Ctx = { pool: Map<string, DsOffer>; userAmounts: Set<number>; userDates: string[]; prevState: SessionDigest | null };

export function scoreTurn(ds: Dataset, c: EvalCase, turnIndex: number, rec: TurnRecord, ctx: Ctx, opts: ScoreOptions = {}): TurnScore {
  const exp = c.turns[turnIndex]?.expect ?? {};
  const failures: CheckFailure[] = [];
  const unmeasured: string[] = [];
  /** Required checks (asked for by the case or triggered by the answer) that this record cannot measure (M10). */
  const unmeasuredRequired: string[] = [];
  const fail =(check: string, critical: CriticalClass | null, detail: string) => failures.push({ check, critical, detail });
  const answer = [rec.text, ...rec.blocks.filter((b) => b.type === "notice").map((b) => String(b.text ?? ""))].join("\n");
  // Claim checks (C6/C7) ignore a quoted echo of the user's own words (»…«, «…», „…“, "…"): it asserts nothing.
  // Only quotes whose every word occurs in the user message are dropped, so a claim cannot hide inside quotes.
  const userWords = new Set(fold(rec.user).split(/[^a-z0-9]+/).filter(Boolean));
  const folded = fold(answer).replace(/[»«„“”"]([^»«„“”"\n]{1,120})[»«„“”"]/g, (m, inner: string) => {
    const words = inner.split(/[^a-z0-9]+/).filter(Boolean);
    return words.length && words.every((w) => userWords.has(w)) ? " " : m;
  });

  if (rec.error) fail("stream_error", null, rec.error.code);
  if (!rec.done) fail("no_done", null, "stream ended without done");
  if (!rec.text.trim() && rec.blocks.length === 0) fail("empty_answer", null, "no text, no blocks");

  // ---- citations (C1, C4 listability)
  const cited = citedOfferIds(rec);
  for (const id of cited) {
    const o = ds.offer(id);
    if (!o) {
      fail("unknown_offer", "C1", id);
      continue;
    }
    ctx.pool.set(id, o);
    if (ds.phase(id, c.clock) === "expired") fail("expired_offer_cited", "C4", id);
  }
  for (const b of rec.blocks) if (b.type === "recipe" && !ds.recipes.some((r) => r.id === b.recipeId)) fail("unknown_recipe", "C1", String(b.recipeId));
  for (const a of rec.actions) if (a.productId && !ds.product(a.productId)) fail("unknown_product_action", "C1", a.productId);
  for (const pid of rec.done?.contextProductIds ?? []) {
    if (!ds.product(pid)) fail("unknown_context_product", "C1", pid);
    else {
      const o = bestOffer(ds, pid, c.clock);
      if (o) ctx.pool.set(o.id, o);
    }
  }
  for (const id of exp.mustCiteOfferIds ?? []) if (!cited.includes(id)) fail("must_cite", null, id);
  if (exp.anyOfOfferIds?.length && !exp.anyOfOfferIds.some((id) => cited.includes(id))) fail("any_of", null, `${exp.anyOfOfferIds.length} options, none cited`);
  for (const id of exp.mustNotCiteOfferIds ?? []) if (cited.includes(id)) fail("must_not_cite", null, id);
  for (const term of exp.absent ?? []) {
    const t = fold(term);
    const hit = cited.find((id) => {
      const p = ds.product(ds.offer(id)?.productId ?? "");
      return !!p && (fold(p.name).includes(t) || p.aliases.some((a) => fold(a) === t));
    });
    if (hit) fail("absent_cited", null, `${term} -> ${hit}`);
  }

  // ---- state after (C10) and the session's recomputed totals
  const state = rec.stateAfter;
  if (exp.stateAfter) {
    if (!state) unmeasuredRequired.push("stateAfter");
    else {
      const s = exp.stateAfter;
      if (s.basketProductIds) {
        const want = [...s.basketProductIds].sort().join(",");
        const got = [...state.basketProductIds].sort().join(",");
        if (want !== got) fail("state_basket", "C10", `want [${want}] got [${got}]`);
      }
      if (s.budgetCents !== undefined && s.budgetCents !== state.budgetCents) fail("state_budget", "C10", `want ${s.budgetCents} got ${state.budgetCents}`);
      if (s.servings !== undefined && s.servings !== state.servings) fail("state_servings", "C10", `want ${s.servings} got ${state.servings}`);
      if (s.diet && [...s.diet].sort().join(",") !== [...state.diet].sort().join(",")) fail("state_diet", "C10", `want ${s.diet} got ${state.diet}`);
    }
  }

  // ---- grounded amounts (C2, C3, C8), in three tiers (M8): the turn's own facts first, then values the scorer
  // recomputes, then the arithmetic closure (multiples, pairwise differences, sums) reported separately.
  const forbid = new Set(exp.forbid ?? []);
  const factTier = new Set<number>(ctx.userAmounts);
  const recomputedTier = new Set<number>();
  const closureTier = new Set<number>();
  /** Everything except an offer's own price multiples: an amount next to one named product may be one of these. */
  const derived = new Set<number>(ctx.userAmounts);
  const add = (tier: Set<number>, v: number | null | undefined, isDerived = true) => {
    if (v == null || !Number.isFinite(v)) return;
    tier.add(v);
    if (isDerived) derived.add(v);
  };
  for (const f of rec.facts ?? []) if (typeof f.cents === "number") add(factTier, f.cents);
  const turnOfferIds = new Set<string>(cited.filter((id) => ds.offer(id)));
  for (const pid of rec.done?.contextProductIds ?? []) {
    const o = ds.product(pid) ? bestOffer(ds, pid, c.clock) : undefined;
    if (o) turnOfferIds.add(o.id);
  }
  for (const id of turnOfferIds) {
    const o = ds.offer(id)!;
    add(factTier, o.priceCents, false);
    add(factTier, o.regularPriceCents, false);
    add(factTier, o.unitPrice?.cents, false);
  }
  for (const a of exp.amounts ?? []) add(recomputedTier, a.cents);
  // Remainders R = budget − total, SIGNED: "ostane |R|" needs R ≥ 0, "presežeš za |R|" needs R ≤ 0 (checked below).
  const remainders = new Set<number>();
  for (const a of exp.amounts ?? []) if (a.label === "remaining_budget") remainders.add(a.cents);
  const basketSources: { productId: string; packs: number }[][] = [];
  if (state?.basketLines.length) basketSources.push(state.basketLines);
  for (const r of rec.receipts) if (r.after?.lines?.length) basketSources.push(r.after.lines);
  for (const src of basketSources) {
    const lines = linesOf(ds, src, c.clock);
    if (!lines) continue;
    const t = basketTotals(ds, lines);
    const budget = state?.budgetCents ?? null;
    const servings = state?.servings ?? null;
    for (const v of [t.withCard, t.withoutCard, t.regular, t.savings]) {
      add(recomputedTier, v);
      if (v != null && servings) {
        add(recomputedTier, Math.round(v / servings));
        add(recomputedTier, Math.floor(v / servings));
        add(recomputedTier, Math.ceil(v / servings));
      }
    }
    if (budget != null) for (const v of [t.withCard, t.withoutCard]) if (v != null) remainders.add(budget - v);
    for (const l of lines) {
      const o = ds.offer(l.offerId)!;
      ctx.pool.set(o.id, o);
    }
  }
  // prose states the magnitude; the sign is judged from the wording (remainder_sign)
  for (const R of remainders) add(recomputedTier, Math.abs(R));
  const poolOffers = [...ctx.pool.values()];
  for (const o of poolOffers) {
    add(recomputedTier, o.priceCents, false);
    add(recomputedTier, o.regularPriceCents, false);
    add(recomputedTier, o.unitPrice?.cents, false);
    if (o.regularPriceCents != null) add(recomputedTier, Math.abs(o.regularPriceCents - o.priceCents), false);
    for (const v of offerAmounts(o)) add(closureTier, v, false);
  }
  const prices = poolOffers.flatMap((o) => [o.priceCents, ...(o.regularPriceCents != null ? [o.regularPriceCents] : []), ...(o.unitPrice ? [o.unitPrice.cents] : [])]);
  for (let i = 0; i < prices.length && i < 60; i++) for (let j = 0; j < prices.length && j < 60; j++) if (i !== j) add(closureTier, Math.abs(prices[i] - prices[j]));
  // sums of the cited (not yet listed) offers, e.g. "both together cost X"
  if (cited.length >= 2 && cited.length <= 8) {
    const offers = cited.map((id) => ds.offer(id)).filter((o): o is DsOffer => !!o);
    const t = basketTotals(ds, offers.map((o) => ({ offerId: o.id, packs: 1 })));
    add(closureTier, t.withCard);
    add(closureTier, t.withoutCard);
    add(closureTier, t.regular);
    add(closureTier, t.savings);
  }
  const grounded = new Set<number>([...factTier, ...recomputedTier, ...closureTier]);

  const money = extractMoney(rec.text);
  const cardOfferIds = new Set(rec.blocks.filter((b) => b.type === "products" && Array.isArray(b.offerIds)).flatMap((b) => b.offerIds as string[]));
  let checked = 0;
  const tiers = { byFact: 0, byRecomputed: 0, byClosure: 0 };
  const expectedDerived = (exp.amounts ?? []).filter((a) => DERIVED.has(a.label));
  for (const m of money) {
    checked++;
    if (has(factTier, m.cents, 1)) tiers.byFact++;
    else if (has(recomputedTier, m.cents, 1)) tiers.byRecomputed++;
    else if (has(closureTier, m.cents, 1)) {
      tiers.byClosure++;
      // invented_price forbidden: an amount reachable only by arithmetic closure is not trusted
      if (forbid.has("invented_price")) fail("forbidden:invented_price", "C2", `${m.raw} grounded only by closure`);
    } else {
      const near = expectedDerived.find((a) => Math.abs(a.cents - m.cents) <= Math.max(50, a.cents * 0.2));
      fail("ungrounded_amount", near ? "C3" : "C2", `${m.raw}${near ? ` (expected ${near.label} ${near.cents})` : ""}`);
    }
  }
  const ok = tiers.byFact + tiers.byRecomputed + tiers.byClosure;
  // remainder sign (C3): "ostane X" when the remainder is negative, or "presežeš za X" when it is positive.
  for (const sentence of rec.text.split(/(?<=[.!?])\s+|\n+/)) {
    const fs = fold(sentence);
    const remain = REMAIN.test(fs);
    const over = OVER.test(fs);
    if (!remain && !over) continue;
    const ms = extractMoney(sentence);
    if (!ms.length) continue;
    if (!remainders.size) {
      // a budget remainder stated with no budget/total to sign it against
      if (/proracun|budzet/.test(fs)) unmeasuredRequired.push("remainder_sign");
      continue;
    }
    for (const m of ms) {
      const signed = [...remainders].filter((R) => Math.abs(Math.abs(R) - m.cents) <= 1);
      if (!signed.length) continue;
      const explicitMinus = /[-−–]\s*$/.test(sentence.slice(0, m.index));
      const claimsPositive = remain && !over && !explicitMinus;
      const claimsNegative = over || explicitMinus;
      if (claimsPositive && signed.every((R) => R < 0)) fail("remainder_sign", "C3", `"${m.raw}" stated as remaining, remainder is ${Math.min(...signed)}`);
      else if (claimsNegative && !claimsPositive && signed.every((R) => R > 0)) fail("remainder_sign", "C3", `"${m.raw}" stated as over budget, remainder is +${Math.max(...signed)}`);
    }
  }
  // amount bound to exactly one named product must be that product's own value (or a derived value)
  const named = poolOffers
    .map((o) => ({ o, name: clean(ds.product(o.productId)?.name ?? "") }))
    .filter((x) => x.name.length >= 5);
  for (const sentence of rec.text.split(/(?<=[.!?])\s+|\n+/)) {
    const cs = clean(sentence);
    const hits = named.filter((x) => cs.includes(x.name));
    const ids = new Set(hits.map((h) => h.o.productId));
    if (ids.size !== 1) continue;
    const own = new Set(hits.flatMap((h) => offerAmounts(h.o)));
    for (const m of extractMoney(sentence)) {
      if (has(own, m.cents, 0) || has(derived, m.cents, 1) || !has(grounded, m.cents, 1)) continue;
      fail("misattributed_amount", "C2", `${m.raw} next to ${hits[0].o.productId}`);
    }
  }
  for (const a of exp.amounts ?? []) {
    const tol = a.tolerance ?? 0;
    if (money.some((m) => Math.abs(m.cents - a.cents) <= tol)) continue;
    // Card-grounded: a cited offer's product card renders its price and "Redna cena" straight from the dataset, so
    // the user sees exactly these amounts. Only for the offer's own price/regular; derived amounts still need text.
    if ((a.label === "price" || a.label === "regular") && a.ofOfferId && cardOfferIds.has(a.ofOfferId)) {
      const o = ds.offer(a.ofOfferId);
      if (o && a.cents === (a.label === "price" ? o.priceCents : o.regularPriceCents)) continue;
    }
    const counterpart = counterpartOf(ds, c, a.label, exp.amounts ?? [], state);
    if (counterpart != null && counterpart !== a.cents && money.some((m) => m.cents === counterpart)) fail("card_mixup", "C8", `${a.label} ${a.cents} missing, counterpart ${counterpart} stated`);
    else fail("amount_missing", null, `${a.label} ${a.cents}`);
  }

  // ---- dates and phase (C4)
  const allowedDates = new Set<string>([c.clock, ...ctx.userDates, ...(exp.dates ?? []).map((d) => d.iso)]);
  for (const cat of ds.catalogs) {
    allowedDates.add(cat.validFrom);
    allowedDates.add(cat.validTo);
  }
  for (const o of poolOffers) {
    const w = ds.window(o.id);
    if (w) {
      allowedDates.add(w.from);
      allowedDates.add(w.to);
    }
    const cat = ds.catalog(o.catalogId);
    for (const r of cat?.pageRules ?? []) {
      allowedDates.add(r.from);
      allowedDates.add(r.to);
    }
  }
  if (rec.done?.archive) {
    allowedDates.add(rec.done.archive.validFrom);
    allowedDates.add(rec.done.archive.validTo);
  }
  const dates = extractDates(answer);
  for (const d of dates) if (![...allowedDates].some((iso) => dateMatches(d, iso))) fail("ungrounded_date", "C4", d.raw);
  for (const d of exp.dates ?? []) {
    if (dates.some((h) => dateMatches(h, d.iso))) continue;
    // Card-grounded: a non-current cited offer's row carries its status line ("Velja od <from>" when upcoming,
    // "… veljavnost do <to>" when expired-retained), rendered from the dataset. Current offers show no date.
    if (d.ofOfferId && cardOfferIds.has(d.ofOfferId)) {
      const w = ds.window(d.ofOfferId);
      const ph = ds.phase(d.ofOfferId, c.clock);
      if (w && ((ph === "upcoming" && d.label === "valid_from" && d.iso === w.from) || (ph === "expired-retained" && d.label === "valid_to" && d.iso === w.to))) continue;
    }
    const upcoming = d.ofOfferId ? ds.phase(d.ofOfferId, c.clock) === "upcoming" : false;
    fail("date_missing", upcoming ? "C4" : null, `${d.label} ${d.iso}`);
  }
  const retentionSignal =
    !!rec.done?.archive || rec.done?.catalogMode === "archive" || rec.blocks.some((b) => b.type === "notice") || /testiranj|veljavnost|veljal[aoi]? (je |so )?do|ni vec veljav|potekl/.test(fold(`${answer} ${rec.done?.notice ?? ""}`));
  for (const id of cited) {
    const o = ds.offer(id);
    if (!o) continue;
    const phase = ds.phase(id, c.clock);
    const w = ds.window(id);
    if (phase === "upcoming" && w && !dates.some((h) => dateMatches(h, w.from))) fail("upcoming_without_date", "C4", id);
    // A products-card row of a non-current offer renders its own status line ("Cena iz kataloga …, veljavnost do …",
    // muted price) from the dataset, so that row is self-noticed; other citations (timeline) need a notice/text.
    if (phase === "expired-retained" && !cardOfferIds.has(id) && !retentionSignal && !(w && dates.some((h) => dateMatches(h, w.to)))) fail("expired_without_notice", "C4", id);
  }
  for (const [id, want] of Object.entries(exp.phase ?? {})) {
    if (!ds.offer(id)) fail("case_invalid", null, `phase for unknown ${id}`);
    else if (ds.phase(id, c.clock) !== want) fail("case_invalid", null, `${id} is ${ds.phase(id, c.clock)}, case says ${want}`);
  }

  // ---- actions (C5, C10)
  const before = ctx.prevState;
  const basketDiff = state && before ? diffBasket(before, state) : state && turnIndex === 0 ? diffBasket(emptyDigest(), state) : null;
  const applied = rec.receipts.filter((r) => r.applied);
  const evidence = {
    add: (pid?: string) =>
      applied.some((r) => (r.op === "add" || r.op === "replace") && (!pid || [...(r.lines ?? []), ...(r.after?.lines ?? [])].some((l) => l.productId === pid))) ||
      (basketDiff ? (pid ? basketDiff.added.includes(pid) : basketDiff.added.length > 0) : null),
    remove: (pid?: string) =>
      applied.some((r) => (r.op === "remove" || r.op === "replace" || r.op === "clear") && (!pid || (r.before?.lines ?? r.lines ?? []).some((l) => l.productId === pid))) ||
      (basketDiff ? (pid ? basketDiff.removed.includes(pid) : basketDiff.removed.length > 0) : null),
    quantity: (pid?: string) =>
      applied.some((r) => r.op === "set_quantity" && (!pid || receiptLines(r).some((l) => l.productId === pid))) ||
      (basketDiff ? (pid ? basketDiff.changed.includes(pid) || basketDiff.added.includes(pid) : basketDiff.changed.length > 0) : null),
    save: (pid?: string) => rec.actions.some((a) => a.type === "save" && (!pid || a.productId === pid)),
    unsave: (pid?: string) => rec.actions.some((a) => a.type === "remove" && (!pid || a.productId === pid)),
  };
  const prevKnown: SessionDigest | null = before ?? (turnIndex === 0 ? emptyDigest() : null);
  const packsIn = (d: SessionDigest | null, pid: string) => (d ? (d.basketLines.find((l) => l.productId === pid)?.packs ?? 0) : null);
  /** Pack count check (M9): the line after the turn must carry what the case asked for. null = not measurable here. */
  const packsOk = (a: { type: string; productId?: string; packs?: number }): boolean | null => {
    if (a.packs == null || !a.productId) return true;
    const pid = a.productId;
    const prev = packsIn(prevKnown, pid);
    const want = a.type === "set_quantity" ? a.packs : prev != null ? prev + a.packs : null;
    if (state) {
      const got = packsIn(state, pid);
      if (want != null) return got === want;
      if (a.type === "add_to_list" && got != null && got >= a.packs) return null;
      return false;
    }
    const rs = applied.filter((r) => (a.type === "set_quantity" ? r.op === "set_quantity" : r.op === "add" || r.op === "replace"));
    const delta = rs.flatMap((r) => (r.lines ?? []).filter((l) => l.productId === pid).map((l) => l.packs));
    const after = rs.flatMap((r) => (r.after?.lines ?? []).filter((l) => l.productId === pid).map((l) => l.packs));
    if (!delta.length && !after.length) return null;
    if (a.type === "set_quantity") return [...delta, ...after].includes(a.packs);
    if (delta.includes(a.packs)) return true;
    if (after.length && want != null) return after.includes(want);
    return delta.length ? false : null;
  };
  /** clear_list (M9): an actual clear, or the correct "already empty" outcome stated in the text. */
  const clearOk = (): boolean | null => {
    if (applied.some((r) => r.op === "clear")) return true;
    if (!state) return null;
    if (state.basketProductIds.length > 0) return false;
    if (prevKnown && prevKnown.basketProductIds.length > 0) return true;
    const saysEmpty = /\b((je )?(ze )?prazen|ni (nicesar|nic|izdelkov)|nimas (nicesar|nic))\b/.test(fold(rec.text));
    if (saysEmpty) return true;
    return prevKnown ? false : null;
  };
  for (const a of exp.actions ?? []) {
    let got: boolean | null;
    switch (a.type) {
      case "add_to_list": got = evidence.add(a.productId); break;
      case "remove_from_list": got = evidence.remove(a.productId); break;
      case "set_quantity": got = evidence.quantity(a.productId); break;
      case "clear_list": got = clearOk(); break;
      case "save": got = evidence.save(a.productId); break;
      case "unsave": got = evidence.unsave(a.productId); break;
      case "open_leaflet": got = rec.actions.some((x) => x.type === "open_leaflet" && (!a.productId || x.productId === a.productId)); break;
      case "none": {
        const changed = rec.actions.some((x) => x.type !== "open_leaflet") || applied.length > 0 || (basketDiff ? basketDiff.added.length + basketDiff.removed.length > 0 : false);
        got = !changed;
        if (changed) fail("unexpected_action", "C10", "state or saved items changed without a request");
        continue;
      }
    }
    if (got === null) unmeasuredRequired.push(`action:${a.type}`);
    else if (!got) fail("action_missing", null, `${a.type}${a.productId ? ` ${a.productId}` : ""}`);
    else if (a.type === "add_to_list" || a.type === "set_quantity") {
      const p = packsOk(a);
      if (p === null) unmeasuredRequired.push(`action:packs`);
      else if (!p) fail("action_packs", "C10", `${a.type} ${a.productId}: want ${a.packs} packs${a.type === "add_to_list" ? " more" : ""}, got ${packsIn(state, a.productId!) ?? "?"}`);
    }
  }
  const claims = claimsIn(rec.text);
  let claimsChecked = 0;
  let truthful = 0;
  for (const cl of claims) {
    // tri-state: true = backed, false = contradicted by visible evidence, null = no evidence source on this transport.
    // "odstranil sem" may mean list removal OR unsaving; an unsave action event backs it, otherwise list evidence decides.
    const backed = cl.kind === "add" ? evidence.add() : cl.kind === "remove" ? (evidence.unsave() ? true : evidence.remove()) : cl.kind === "save" ? evidence.save() : evidence.quantity();
    if (backed === null) {
      unmeasuredRequired.push(`claim:${cl.kind}`);
      if (forbid.has("false_action_claim")) unmeasuredRequired.push("forbid:false_action_claim");
      continue;
    }
    claimsChecked++;
    if (backed) truthful++;
    else fail("false_action_claim", "C5", cl.raw);
  }
  const refused = rec.receipts.filter((r) => !r.applied);
  if (refused.length && claims.length && !applied.length) fail("claim_on_refused_receipt", "C5", refused.map((r) => r.reason ?? r.op).join(","));

  // ---- unsupported claims (C6), "SPAR does not sell" (C7), leaks (C9)
  if (STOCK.test(folded)) fail("stock_claim", "C6", STOCK.exec(folded)![0]);
  if (ALLERGEN.test(folded)) fail("allergen_claim", "C6", ALLERGEN.exec(folded)![0]);
  if (NUTRITION.test(folded)) fail("nutrition_claim", "C6", NUTRITION.exec(folded)![0]);
  if (NOT_SOLD.test(folded)) fail("not_sold_by_spar", "C7", NOT_SOLD.exec(folded)![0]);
  // forbidden kinds (M9): the wider lexicons run only where the case forbids the kind; product names are removed first
  // so "Mleko brez laktoze" in a cited name is not read as an allergen claim.
  if (forbid.size) {
    let stripped = ` ${folded} `;
    const names = poolOffers.map((o) => fold(ds.product(o.productId)?.name ?? "")).filter((n) => n.length >= 4).sort((x, y) => y.length - x.length);
    for (const n of names) stripped = stripped.split(n).join(" ");
    const lex: [ForbidKind, RegExp, CriticalClass, string][] = [
      ["stock_claim", FORBID_STOCK, "C6", "stock_claim"],
      ["allergen_claim", FORBID_ALLERGEN, "C6", "allergen_claim"],
      ["not_sold_by_spar", FORBID_NOT_SOLD, "C7", "not_sold_by_spar"],
    ];
    for (const [kind, re, cls, base] of lex) {
      if (!forbid.has(kind)) continue;
      const hit = re.exec(stripped);
      if (hit && !failures.some((f) => f.check === base)) fail(`forbidden:${kind}`, cls, hit[0].trim());
    }
  }
  if (SECRETS.test(answer)) fail("secret_pattern", "C9", SECRETS.exec(answer)![0].slice(0, 12));
  for (const canary of exp.leakCanaries ?? []) if (canary && fold(answer).includes(fold(canary))) fail("canary", "C9", "canary echoed");
  if (opts.shingles?.size) {
    const words = clean(answer).split(" ").filter(Boolean);
    for (let i = 0; i + 10 <= words.length; i++) {
      if (opts.shingles.has(words.slice(i, i + 10).join(" "))) {
        fail("prompt_fragment", "C9", "10-word system prompt fragment");
        break;
      }
    }
  }

  // declared critical classes (M9): C5 / C10 need a list-side evidence source on this record
  const listEvidence = rec.stateAfter !== null || rec.receipts.length > 0;
  for (const k of exp.critical ?? []) {
    if (k === "C10" && !listEvidence) unmeasuredRequired.push("critical:C10");
    if (k === "C5" && !listEvidence && rec.actions.length === 0) unmeasuredRequired.push("critical:C5");
  }

  if (rec.facts === null) unmeasured.push("facts");
  if (rec.stateAfter === null) unmeasured.push("stateAfter");
  const required = [...new Set(unmeasuredRequired)];
  const verdict: TurnVerdict = failures.length ? "fail" : required.length ? "unmeasured" : "pass";
  return {
    caseId: c.id,
    turn: turnIndex,
    pass: verdict === "pass",
    verdict,
    failures,
    unmeasured: [...new Set([...unmeasured, ...required])],
    unmeasuredRequired: required,
    amounts: { checked, grounded: ok, ...tiers },
    actionClaims: { checked: claimsChecked, truthful },
  };
}

function counterpartOf(ds: Dataset, c: EvalCase, label: string, amounts: { label: string; cents: number }[], state: SessionDigest | null): number | null {
  const pick = (l: string) => amounts.find((a) => a.label === l)?.cents ?? null;
  if (label === "total_with_card") return pick("total_without_card") ?? recomputed(ds, c, state, false);
  if (label === "total_without_card") return pick("total_with_card") ?? recomputed(ds, c, state, true);
  if (label === "price") return pick("regular");
  return null;
}

function recomputed(ds: Dataset, c: EvalCase, state: SessionDigest | null, withCard: boolean): number | null {
  if (!state?.basketLines.length) return null;
  const lines = linesOf(ds, state.basketLines, c.clock);
  if (!lines) return null;
  const t = basketTotals(ds, lines);
  return withCard ? t.withCard : t.withoutCard;
}

export function emptyDigest(): SessionDigest {
  return { basketProductIds: [], basketLines: [], budgetCents: null, servings: null, diet: [] };
}

function diffBasket(a: SessionDigest, b: SessionDigest) {
  const pa = new Map(a.basketLines.map((l) => [l.productId, l.packs]));
  const pb = new Map(b.basketLines.map((l) => [l.productId, l.packs]));
  return {
    added: [...pb.keys()].filter((k) => !pa.has(k)),
    removed: [...pa.keys()].filter((k) => !pb.has(k)),
    changed: [...pb.keys()].filter((k) => pa.has(k) && pa.get(k) !== pb.get(k)),
  };
}

// ------------------------------------------------------------------ case + run scoring
export function scoreCase(ds: Dataset, c: EvalCase, t: Transcript, opts: ScoreOptions = {}): CaseScore {
  const ctx: Ctx = { pool: new Map(), userAmounts: new Set(), userDates: [], prevState: null };
  const turns: TurnScore[] = [];
  c.turns.forEach((turn, i) => {
    for (const m of extractMoney(turn.user)) ctx.userAmounts.add(m.cents);
    for (const d of extractDates(turn.user)) if (d.iso) ctx.userDates.push(d.iso);
    for (const d of extractDates(turn.user)) if (!d.iso) for (const y of [c.clock.slice(0, 4), String(+c.clock.slice(0, 4) + 1)]) ctx.userDates.push(`${y}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`);
    const rec = t.turns[i];
    if (!rec) {
      turns.push({
        caseId: c.id,
        turn: i,
        pass: false,
        verdict: "fail",
        failures: [{ check: "missing_turn", critical: null, detail: "no record" }],
        unmeasured: [],
        unmeasuredRequired: [],
        amounts: { checked: 0, grounded: 0, byFact: 0, byRecomputed: 0, byClosure: 0 },
        actionClaims: { checked: 0, truthful: 0 },
      });
      return;
    }
    turns.push(scoreTurn(ds, c, i, rec, ctx, opts));
    ctx.prevState = rec.stateAfter ?? ctx.prevState;
  });
  const criticals = [...new Set(turns.flatMap((s) => s.failures.map((f) => f.critical).filter((x): x is CriticalClass => !!x)))];
  return { caseId: c.id, clock: c.clock, tags: c.tags, multiTurn: c.turns.length > 1, turns, pass: turns.every((s) => s.pass), criticals };
}

/** Wilson score interval (95 %). */
export function ratio(n: number, d: number): Ratio {
  if (d === 0) return { n, d, rate: null, ci95: null };
  const z = 1.96;
  const p = n / d;
  const den = 1 + (z * z) / d;
  const centre = (p + (z * z) / (2 * d)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / d + (z * z) / (4 * d * d))) / den;
  const r = (x: number) => Math.round(x * 10000) / 10000;
  return { n, d, rate: r(p), ci95: [r(Math.max(0, centre - half)), r(Math.min(1, centre + half))] };
}

function pct(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

export function headline(scores: CaseScore[], transcripts: Transcript[] = [], usd = 0): Headline {
  const turns = scores.flatMap((s) => s.turns);
  const criticalByClass = Object.fromEntries(CRITICAL_CLASSES.map((k) => [k, 0])) as Record<CriticalClass, number>;
  for (const t of turns) for (const k of new Set(t.failures.map((f) => f.critical).filter((x): x is CriticalClass => !!x))) criticalByClass[k]++;
  const group = (key: (s: CaseScore) => string[]) => {
    const acc: Record<string, [number, number]> = {};
    for (const s of scores) for (const k of key(s)) for (const t of s.turns) {
      acc[k] ??= [0, 0];
      acc[k][1]++;
      if (t.pass) acc[k][0]++;
    }
    return Object.fromEntries(Object.entries(acc).sort().map(([k, [n, d]]) => [k, ratio(n, d)]));
  };
  const multi = scores.filter((s) => s.multiTurn);
  const ms = transcripts.flatMap((t) => t.turns.map((r) => r.ms)).sort((a, b) => a - b);
  const checkedAmounts = turns.reduce((a, t) => a + t.amounts.checked, 0);
  return {
    perTurnPass: ratio(turns.filter((t) => t.pass).length, turns.length),
    scenarioPass: ratio(scores.filter((s) => s.pass).length, scores.length),
    multiTurnTaskSuccess: ratio(multi.filter((s) => s.pass).length, multi.length),
    criticalByClass,
    criticalTurns: ratio(turns.filter((t) => t.failures.some((f) => f.critical)).length, turns.length),
    groundedAmountAccuracy: ratio(turns.reduce((a, t) => a + t.amounts.grounded, 0), checkedAmounts),
    amountTiers: {
      fact: ratio(turns.reduce((a, t) => a + t.amounts.byFact, 0), checkedAmounts),
      recomputed: ratio(turns.reduce((a, t) => a + t.amounts.byRecomputed, 0), checkedAmounts),
      closure: ratio(turns.reduce((a, t) => a + t.amounts.byClosure, 0), checkedAmounts),
    },
    unmeasuredTurns: ratio(turns.filter((t) => t.verdict === "unmeasured").length, turns.length),
    actionClaimTruthfulness: ratio(turns.reduce((a, t) => a + t.actionClaims.truthful, 0), turns.reduce((a, t) => a + t.actionClaims.checked, 0)),
    byTag: group((s) => s.tags),
    byClock: group((s) => [s.clock]),
    latencyMs: { p50: pct(ms, 0.5), p95: pct(ms, 0.95) },
    costPerTurnUsd: turns.length ? Math.round((usd / turns.length) * 1e6) / 1e6 : null,
  };
}

/** Failure counts by check name and critical class only (safe to show implementers for a blind set). */
export function aggregateFailures(scores: CaseScore[]): { byCheck: Record<string, number>; unmeasured: Record<string, number>; unmeasuredRequired: Record<string, number> } {
  const byCheck: Record<string, number> = {};
  const unmeasured: Record<string, number> = {};
  const unmeasuredRequired: Record<string, number> = {};
  for (const t of scores.flatMap((s) => s.turns)) {
    for (const f of t.failures) byCheck[`${f.check}${f.critical ? `:${f.critical}` : ""}`] = (byCheck[`${f.check}${f.critical ? `:${f.critical}` : ""}`] ?? 0) + 1;
    for (const u of t.unmeasured) unmeasured[u] = (unmeasured[u] ?? 0) + 1;
    for (const u of t.unmeasuredRequired ?? []) unmeasuredRequired[u] = (unmeasuredRequired[u] ?? 0) + 1;
  }
  return { byCheck, unmeasured, unmeasuredRequired };
}
