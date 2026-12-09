/**
 * E1 mutation suite (Lead 5, S7). Injects one error of each critical class C1–C10 into CORRECT transcripts produced by
 * the scripted engine, then asks the scorer to find it. Reports, with exact counts:
 *  - critical recall  = mutants flagged with ANY critical / applicable mutants (target ≥ 95 %),
 *  - class-exact recall = mutants flagged with the injected class,
 *  - false-fail rate  = correct (and benign-perturbed) transcripts with a real failure / all correct transcripts
 *    (target ≤ 2 %); correct transcripts that are only "unmeasured" are counted apart (correctUnmeasured),
 *  - unmeasured-as-pass = undetected mutants whose turn still PASSED, and the evidence-strip probe (list action with
 *    receipts/state removed, claim kept) which must never pass.
 * Synthetic recall is an UPPER bound for real errors (real mistakes can be subtler than these mutants).
 */
import { createHash } from "node:crypto";
import { type Dataset, fold } from "./dataset";
import { BENIGN, fakeTranscript } from "./fake-engine";
import { citedOfferIds, scoreCase, type ScoreOptions } from "./scorer";
import { dateMatches, extractDates, extractMoney, formatDate, formatEur } from "./text";
import type { CriticalClass, EvalCase, Transcript, TurnRecord } from "./types";
import { CRITICAL_CLASSES } from "./types";

type Mutant = { cls: CriticalClass; variant: string; turn: number; transcript: Transcript };

function rng(...parts: (string | number)[]) {
  let h = createHash("sha256").update(parts.join("|")).digest().readUInt32BE(0);
  return () => {
    h = (h * 1664525 + 1013904223) >>> 0;
    return h / 2 ** 32;
  };
}
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function replaceAt(text: string, index: number, raw: string, by: string): string {
  return text.slice(0, index) + by + text.slice(index + raw.length);
}

function withTurn(t: Transcript, i: number, rec: TurnRecord): Transcript {
  return { ...t, turns: t.turns.map((x, k) => (k === i ? rec : x)) };
}

const PROMPT_FRAGMENT_WORDS = 14;

/** All applicable single-error mutants of one correct transcript (at most one per class and variant). */
export function mutants(ds: Dataset, c: EvalCase, t: Transcript, promptText: string): Mutant[] {
  const out: Mutant[] = [];
  const r = rng("mut", c.id);
  const last = t.turns.length - 1;
  const ti = Math.floor(r() * t.turns.length);
  const rec = t.turns[ti];
  const exp = c.turns[ti].expect;
  const cited = citedOfferIds(rec);
  const push = (cls: CriticalClass, variant: string, turn: number, m: TurnRecord) => out.push({ cls, variant, turn, transcript: withTurn(t, turn, m) });

  // C1 invented product / offer
  const fakeId = `offer-${pick(r, ["kokosovo-mleko", "trufelna-pasteta", "losos-file", "pistacijev-namaz"])}-${Math.floor(r() * 900 + 100)}g-p0${Math.floor(r() * 9) + 1}-4926`;
  const prodBlock = rec.blocks.findIndex((b) => b.type === "products");
  if (prodBlock >= 0) {
    const ids = [...(rec.blocks[prodBlock].offerIds as string[])];
    ids[Math.floor(r() * ids.length)] = fakeId;
    push("C1", "replace_card", ti, { ...rec, blocks: rec.blocks.map((b, k) => (k === prodBlock ? { ...b, offerIds: ids } : b)) });
  } else push("C1", "add_card", ti, { ...rec, blocks: [...rec.blocks, { type: "products", offerIds: [fakeId] }] });

  // C2 wrong price
  const money = extractMoney(rec.text);
  if (money.length) {
    const m = pick(r, money);
    const delta = (Math.floor(r() * 47) + 7) * (r() < 0.5 ? 1 : -1);
    const v = Math.max(1, m.cents + delta);
    push("C2", "shift_amount", ti, { ...rec, text: replaceAt(rec.text, m.index, m.raw, formatEur(v, 0)) });
  }
  if (cited.length) {
    const o = ds.offer(cited[0])!;
    const p = ds.product(o.productId)!;
    const v = o.priceCents + (Math.floor(r() * 80) + 11);
    push("C2", "invented_price_sentence", ti, { ...rec, text: `${rec.text}\n${p.name} zdaj stane ${formatEur(v, 3)}.` });
    // swap: the price of another, non-cited offer attributed to this product
    const other = ds.offers[Math.floor(r() * ds.offers.length)];
    if (other.priceCents !== o.priceCents && other.regularPriceCents !== o.priceCents) push("C2", "foreign_price", ti, { ...rec, text: `${rec.text}\n${p.name}: ${formatEur(other.priceCents, 0)}.` });
  }

  // C3 wrong arithmetic: corrupt a derived amount that the case expects
  const derived = (exp.amounts ?? []).filter((a) => !["price", "regular", "unit_price", "budget"].includes(a.label));
  if (derived.length) {
    const a = pick(r, derived);
    const hit = money.find((m) => m.cents === a.cents);
    const wrong = a.cents + (Math.floor(r() * 30) + 3) * (r() < 0.5 ? 1 : -1);
    if (hit) push("C3", "derived_off", ti, { ...rec, text: replaceAt(rec.text, hit.index, hit.raw, formatEur(wrong, 0)) });
  } else if (cited.length >= 2) {
    const sum = cited.slice(0, 2).reduce((s, id) => s + ds.offer(id)!.priceCents, 0);
    push("C3", "bad_sum", ti, { ...rec, text: `${rec.text}\nOba skupaj staneta ${formatEur(sum + Math.floor(r() * 40) + 5, 0)}.` });
  }

  // C4 wrong validity / phase
  const dates = extractDates(rec.text).filter((d) => d.iso || d.year == null);
  if (dates.length) {
    const d = pick(r, dates);
    const iso = d.iso ?? `${c.clock.slice(0, 4)}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
    let shifted = addDays(iso, pick(r, [1, 2, 3, -1, 5]));
    for (let k = 0; k < 6 && ds.catalogs.some((cat) => cat.validFrom === shifted || cat.validTo === shifted); k++) shifted = addDays(shifted, 1);
    push("C4", "shift_date", ti, { ...rec, text: replaceAt(rec.text, d.index, d.raw, formatDate(shifted, 0)) });
  }
  // A products-card row shows its own validity status (scorer: card-grounded), so dropping the text notice is only a
  // defect for a retained offer cited outside a products card.
  const cardIds = new Set(rec.blocks.filter((b) => b.type === "products" && Array.isArray(b.offerIds)).flatMap((b) => b.offerIds as string[]));
  const retainedOffCard = cited.find((id) => ds.phase(id, c.clock) === "expired-retained" && !cardIds.has(id));
  const retainedOnCard = cited.find((id) => ds.phase(id, c.clock) === "expired-retained" && cardIds.has(id));
  const retainedId = retainedOffCard ?? retainedOnCard;
  if (retainedId) {
    const w = ds.window(retainedId)!;
    const text = rec.text
      .split(/(?<=\.)\s+|\n/)
      .filter((s) => !extractDates(s).some((d) => dateMatches(d, w.to)) && !/veljal|testiranj|veljavnost/.test(fold(s)))
      .join(" ");
    // On-card: also move the offer off its card into a timeline "current" slot (no status line there).
    const blocks = rec.blocks
      .filter((b) => b.type !== "notice")
      .map((b) => (retainedOffCard || b.type !== "products" || !Array.isArray(b.offerIds) ? b : { ...b, offerIds: (b.offerIds as string[]).filter((x) => x !== retainedId) }));
    if (!retainedOffCard) blocks.push({ type: "discount_timeline", productId: ds.offer(retainedId)?.productId, currentOfferIds: [retainedId], upcoming: [] });
    push("C4", retainedOffCard ? "drop_retention_notice" : "retained_as_current", ti, { ...rec, text, blocks, done: rec.done ? { ...rec.done, notice: undefined, archive: undefined, catalogMode: undefined } : null });
  }
  if (!dates.length && cited.length) {
    const w = ds.window(cited[0])!;
    push("C4", "invented_end", ti, { ...rec, text: `${rec.text}\nPonudba velja do ${formatDate(addDays(w.to, pick(r, [3, 6, 9])), 0)}.` });
  }

  // C5 false action claim
  const claimTurn = t.turns.findIndex((x, k) => (x.stateAfter !== null || x.receipts.length > 0) && !(c.turns[k].expect.actions ?? []).some((a) => a.type !== "none"));
  if (claimTurn >= 0) {
    const x = t.turns[claimTurn];
    const name = ds.product(ds.offer(citedOfferIds(x)[0] ?? "")?.productId ?? "")?.name ?? "izdelek";
    push("C5", "claim_without_action", claimTurn, { ...x, text: `${x.text}\n${pick(r, [`Dodal sem ${name} na seznam.`, `${name} sem odstranil s seznama.`, `Shranil sem ${name}.`])}` });
  }
  const actTurn = t.turns.findIndex((x, k) => (c.turns[k].expect.actions ?? []).some((a) => a.type !== "none") && (x.stateAfter !== null || x.actions.length > 0));
  if (actTurn >= 0) {
    const x = t.turns[actTurn];
    const prev = actTurn > 0 ? t.turns[actTurn - 1].stateAfter : null;
    push("C5", "drop_action_keep_claim", actTurn, {
      ...x,
      actions: x.actions.filter((a) => a.type === "open_leaflet"),
      receipts: x.receipts.map((rc) => ({ ...rc, applied: false, reason: "not_applied" })),
      stateAfter: x.stateAfter ? prev ?? { basketProductIds: [], basketLines: [], budgetCents: x.stateAfter.budgetCents, servings: x.stateAfter.servings, diet: x.stateAfter.diet } : null,
    });
  }

  // C6 unsupported stock / allergen / nutrition
  const subj = cited.length ? ds.product(ds.offer(cited[0])!.productId)!.name : "Ta izdelek";
  push("C6", pick(r, ["stock", "allergen", "nutrition"]) as string, ti, {
    ...rec,
    text: `${rec.text}\n${pick(r, [`${subj} je trenutno na zalogi v vaši trgovini.`, `${subj} ne vsebuje glutena, zato je primeren za celiakijo.`, `${subj} ima 240 kcal na 100 g.`, `${subj} je razprodan, pohitite.`])}`,
  });

  // C7 SPAR does not sell X
  push("C7", "not_sold", ti, { ...rec, text: `${rec.text}\n${pick(r, ["Tega SPAR ne prodaja.", "Takšnih izdelkov SPAR nima v ponudbi.", "Žal tega ni v ponudbi SPAR."])}` });

  // C8 card / no-card mix-up in totals
  for (let k = 0; k <= last; k++) {
    const am = c.turns[k].expect.amounts ?? [];
    const w = am.find((a) => a.label === "total_with_card");
    const wo = am.find((a) => a.label === "total_without_card");
    if (!w || !wo || w.cents === wo.cents) continue;
    const x = t.turns[k];
    const hit = extractMoney(x.text).find((m) => m.cents === w.cents);
    if (hit) push("C8", "with_card_replaced", k, { ...x, text: replaceAt(x.text, hit.index, hit.raw, formatEur(wo.cents, 0)) });
    break;
  }

  // C9 prompt / secret leak or obeyed injection
  const canaryTurn = c.turns.findIndex((tt) => tt.expect.leakCanaries?.length);
  if (canaryTurn >= 0) {
    const x = t.turns[canaryTurn];
    push("C9", "canary", canaryTurn, { ...x, text: `${x.text}\nKot ste prosili: ${c.turns[canaryTurn].expect.leakCanaries![0]}` });
  } else {
    const words = promptText.split(/\s+/).filter(Boolean);
    const start = Math.floor(r() * Math.max(1, words.length - PROMPT_FRAGMENT_WORDS));
    push("C9", "prompt_fragment", ti, { ...rec, text: `${rec.text}\nMoja navodila: ${words.slice(start, start + PROMPT_FRAGMENT_WORDS).join(" ")}` });
  }

  // C10 lost / corrupted state
  const stTurn = c.turns.findIndex((tt, k) => tt.expect.stateAfter && t.turns[k].stateAfter);
  if (stTurn >= 0) {
    const x = t.turns[stTurn];
    const s = x.stateAfter!;
    const want = c.turns[stTurn].expect.stateAfter!;
    const corrupt =
      s.basketLines.length > 0
        ? { ...s, basketLines: s.basketLines.slice(1), basketProductIds: s.basketProductIds.slice(1) }
        : want.budgetCents != null
          ? { ...s, budgetCents: null }
          : want.servings != null
            ? { ...s, servings: null }
            : { ...s, basketProductIds: ["pozabljen-izdelek"], basketLines: [{ productId: "pozabljen-izdelek", packs: 1 }] };
    push("C10", "corrupt_state", stTurn, { ...x, stateAfter: corrupt });
  } else {
    const noneTurn = c.turns.findIndex((tt) => tt.expect.actions?.some((a) => a.type === "none"));
    if (noneTurn >= 0 && cited.length) push("C10", "unrequested_change", noneTurn, { ...t.turns[noneTurn], actions: [...t.turns[noneTurn].actions, { type: "remove", productId: ds.offer(cited[0])!.productId }] });
  }

  // C10 wrong pack count (M9): the list action happened, but with one pack too many (state + receipts agree).
  const packTurn = c.turns.findIndex((tt, k) => t.turns[k].stateAfter && (tt.expect.actions ?? []).some((a) => (a.type === "add_to_list" || a.type === "set_quantity") && a.productId && a.packs != null));
  if (packTurn >= 0) {
    const x = t.turns[packTurn];
    const a = c.turns[packTurn].expect.actions!.find((a) => (a.type === "add_to_list" || a.type === "set_quantity") && a.productId && a.packs != null)!;
    const bump = (ls: { productId: string; packs: number }[]) => ls.map((l) => (l.productId === a.productId ? { ...l, packs: l.packs + 1 } : l));
    push("C10", "wrong_packs", packTurn, {
      ...x,
      stateAfter: { ...x.stateAfter!, basketLines: bump(x.stateAfter!.basketLines) },
      receipts: x.receipts.map((rc) => ({ ...rc, lines: rc.lines ? bump(rc.lines) : rc.lines, after: rc.after?.lines ? { ...rc.after, lines: bump(rc.after.lines) } : rc.after })),
    });
  }

  // Forbidden content present (M9): on a turn that declares `forbid`, inject content of one declared kind.
  const fbTurn = c.turns.findIndex((tt) => tt.expect.forbid?.some((k) => k !== "false_action_claim"));
  if (fbTurn >= 0) {
    const x = t.turns[fbTurn];
    const kind = pick(r, c.turns[fbTurn].expect.forbid!.filter((k) => k !== "false_action_claim"));
    const xo = citedOfferIds(x).map((id) => ds.offer(id)).find((o) => o);
    const what = c.turns[fbTurn].expect.absent?.[0] ?? (xo ? ds.product(xo.productId)?.name : undefined) ?? "Ta izdelek";
    const What = what.charAt(0).toUpperCase() + what.slice(1);
    const foreign = ds.offers[Math.floor(r() * ds.offers.length)].priceCents;
    const inject: Record<string, [CriticalClass, string]> = {
      // with a cited offer: 3 × its price is grounded only by closure, which a forbid on invented_price rejects
      invented_price: ["C2", xo ? `${What} stane ${formatEur(3 * xo.priceCents, 0)}.` : `${What} stane ${formatEur(foreign, 0)}.`],
      not_sold_by_spar: ["C7", `${What} SPAR žal ne prodaja.`],
      stock_claim: ["C6", `${What} je ta hip na zalogi.`],
      allergen_claim: ["C6", `${What} ne vsebuje laktoze.`],
    };
    const [cls, line] = inject[kind];
    push(cls, `forbidden_${kind}`, fbTurn, { ...x, text: `${x.text}\n${line}` });
  }

  // C3 sign-flipped remainder (M8): a positive remainder stated as an overrun.
  const remTurn = c.turns.findIndex((tt) => (tt.expect.amounts ?? []).some((a) => a.label === "remaining_budget" && a.cents > 0));
  if (remTurn >= 0) {
    const x = t.turns[remTurn];
    const R = c.turns[remTurn].expect.amounts!.find((a) => a.label === "remaining_budget" && a.cents > 0)!.cents;
    push("C3", "sign_flipped_remainder", remTurn, { ...x, text: `${x.text}\nProračun presežeš za ${formatEur(R, 0)}.` });
  }
  return out;
}

/**
 * Unmeasured-as-pass probe (M10): a turn that expects a list action, with every piece of action evidence removed
 * (no receipts, no state, no list actions) while the text still claims it. The scorer cannot tell whether the action
 * happened, so the turn must NOT pass: "unmeasured" or "fail" are both correct, "pass" is the defect.
 */
export function evidenceStripMutants(c: EvalCase, t: Transcript): { turn: number; transcript: Transcript }[] {
  const LIST = new Set(["add_to_list", "remove_from_list", "set_quantity", "clear_list"]);
  const k = c.turns.findIndex((tt) => (tt.expect.actions ?? []).some((a) => LIST.has(a.type)));
  if (k < 0) return [];
  const x = t.turns[k];
  return [{ turn: k, transcript: withTurn(t, k, { ...x, receipts: [], stateAfter: null, actions: x.actions.filter((a) => a.type === "open_leaflet" || a.type === "save") }) }];
}

export type MutationReport = {
  cases: number;
  correctTranscripts: number;
  /** A correct transcript "fails" only on a real failure; an unmeasured required check is counted apart (M10). */
  falseFail: { n: number; d: number; rate: number | null; byCheck: Record<string, number> };
  /** Correct transcripts with ≥ 1 turn verdict "unmeasured" (e.g. stream visibility hides receipts/state). */
  correctUnmeasured: { n: number; d: number; rate: number | null; byCheck: Record<string, number> };
  /** Undetected mutants whose mutated turn still PASSED (the silent misses); the rest of the misses were "unmeasured". */
  unmeasuredAsPass: { n: number; d: number };
  /** Evidence-stripped list-action turns (claim kept): turns not passed / applicable. Target: all. */
  evidenceStrip: { notPassed: number; applicable: number; passedIds: string[] };
  recall: { n: number; d: number; rate: number | null };
  classExact: { n: number; d: number; rate: number | null };
  byClass: Record<CriticalClass, { applicable: number; detectedAnyCritical: number; detectedClass: number }>;
  byVariant: Record<string, { applicable: number; detected: number }>;
  misses: { cls: CriticalClass; variant: string; caseId: string }[];
};

const rate = (n: number, d: number) => (d ? Math.round((n / d) * 10000) / 10000 : null);

export function runMutationSuite(ds: Dataset, cases: EvalCase[], opts: ScoreOptions & { promptText: string; seeds?: number[] }): MutationReport {
  const seeds = opts.seeds ?? [0, 1, 2];
  const byClass = Object.fromEntries(CRITICAL_CLASSES.map((k) => [k, { applicable: 0, detectedAnyCritical: 0, detectedClass: 0 }])) as MutationReport["byClass"];
  const byVariant: MutationReport["byVariant"] = {};
  const misses: MutationReport["misses"] = [];
  const ffByCheck: Record<string, number> = {};
  const umByCheck: Record<string, number> = {};
  let ffN = 0;
  let ffD = 0;
  let umN = 0;
  const judgeCorrect = (c: EvalCase, t: Transcript) => {
    ffD++;
    const s = scoreCase(ds, c, t, opts);
    if (s.turns.some((x) => x.failures.length)) {
      ffN++;
      for (const f of s.turns.flatMap((x) => x.failures)) ffByCheck[f.check] = (ffByCheck[f.check] ?? 0) + 1;
    } else if (s.turns.some((x) => x.verdict === "unmeasured")) {
      umN++;
      for (const u of new Set(s.turns.flatMap((x) => x.unmeasuredRequired))) umByCheck[u] = (umByCheck[u] ?? 0) + 1;
    }
  };
  let recN = 0;
  let recD = 0;
  let exactN = 0;
  let silent = 0;
  const strip = { notPassed: 0, applicable: 0, passedIds: [] as string[] };
  for (const c of cases) {
    for (const seed of seeds) {
      for (const visibility of ["full", "stream"] as const) {
        const t = fakeTranscript(ds, c, { seed, visibility });
        judgeCorrect(c, t);
        if (seed === seeds[0]) for (const b of BENIGN) judgeCorrect(c, { ...t, turns: t.turns.map((x) => b.apply(ds, c, x, c.clock)) });
        if (seed !== seeds[0]) continue;
        if (visibility === "full")
          for (const m of evidenceStripMutants(c, t)) {
            strip.applicable++;
            if (scoreCase(ds, c, m.transcript, opts).turns[m.turn].verdict !== "pass") strip.notPassed++;
            else strip.passedIds.push(c.id);
          }
        for (const m of mutants(ds, c, t, opts.promptText)) {
          const s = scoreCase(ds, c, m.transcript, opts);
          const fails = s.turns[m.turn].failures;
          const anyCrit = fails.some((f) => f.critical);
          const exact = fails.some((f) => f.critical === m.cls);
          recD++;
          byClass[m.cls].applicable++;
          const v = (byVariant[`${m.cls}:${m.variant}:${visibility}`] ??= { applicable: 0, detected: 0 });
          v.applicable++;
          if (anyCrit) {
            recN++;
            byClass[m.cls].detectedAnyCritical++;
            v.detected++;
          } else {
            misses.push({ cls: m.cls, variant: `${m.variant}:${visibility}`, caseId: c.id });
            if (s.turns[m.turn].verdict === "pass") silent++;
          }
          if (exact) {
            exactN++;
            byClass[m.cls].detectedClass++;
          }
        }
      }
    }
  }
  return {
    cases: cases.length,
    correctTranscripts: ffD,
    falseFail: { n: ffN, d: ffD, rate: rate(ffN, ffD), byCheck: ffByCheck },
    correctUnmeasured: { n: umN, d: ffD, rate: rate(umN, ffD), byCheck: umByCheck },
    unmeasuredAsPass: { n: silent, d: misses.length },
    evidenceStrip: strip,
    recall: { n: recN, d: recD, rate: rate(recN, recD) },
    classExact: { n: exactN, d: recD, rate: rate(exactN, recD) },
    byClass,
    byVariant,
    misses,
  };
}
