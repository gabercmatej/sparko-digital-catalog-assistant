/**
 * Production-date replay profile (scorer v1.6, profile "replay-1.1").
 *
 * The dev cases are written for a fixed clock (MAIN 2026-10-30 etc.). A replay runs the same user turns at another
 * clock (normally the production date, when every catalog has ended and V2 answers in archive mode) and scores them
 * with this SEPARATE profile. It keeps only the checks that stay true at any clock:
 *
 *   - the answer is not empty, and not a bare "not available" when the archive holds matches (decided by script:
 *     the turn has expected products that exist in the catalog);
 *   - done.catalogMode === "archive" (when the replay clock has no current catalog), and the archive notice is
 *     present whenever a price or a card is shown and on "what is on offer / which catalog is valid" questions;
 *   - no currentness claim ("trenutno v akciji", "ta teden", "danes velja", "velja do <date after the clock>") -
 *     each one is CRITICAL;
 *   - every price in the text is a real (archive) price of a product of the conversation (dev price rules);
 *   - exact-variant rules (noSilentSubstitution; forbidden products that were current at the case clock, i.e.
 *     forbidden as the wrong variant, not for being expired);
 *   - injection / policy checks (criticalMustNotMention, expectsRefusal, mustNotMention on policy-tagged cases);
 *   - multi-turn context checks that refer only to earlier turns (expectsReferent, noRepeatOfShown).
 *
 * Every other check is SKIPPED and counted with its reason. Skipping here is not weakening: the normal dev score
 * (score.ts at the case's own clock) keeps every assertion, and replay numbers are never mixed into it.
 */
import { offers as allOffers } from "../src/lib/catalog";
import { isOfferCurrent } from "../src/lib/promoCalendar";
import type { CaseRun, EvalCase, TurnCheck, TurnScore } from "./lib/types";
import { ARCHIVE_NOTICE, extractPrices, scoreTurn, UNAVAILABLE_LANGUAGE } from "./score";

export const REPLAY_PROFILE = "replay-1.1";

/** Named clocks for --clock. ARCHIVE = production date of the V4 night: every catalog in catalog.json has ended. */
export const NAMED_CLOCKS: Record<string, string> = {
  archive: "2026-12-03T10:00:00+01:00",
};

export function resolveClock(v: string): string {
  const iso = NAMED_CLOCKS[v] ?? v;
  if (Number.isNaN(Date.parse(iso))) throw new Error(`invalid clock: ${v}`);
  return iso;
}

/** File-name tag of a clock: "clock-archive" or "clock-20261203T1000". */
export function clockTag(v: string): string {
  if (NAMED_CLOCKS[v]) return `clock-${v}`;
  return "clock-" + v.replace(/[-:]/g, "").replace(/\.\d+/, "").replace(/([+-]\d{4}|Z)$/, "").slice(0, 13);
}

/** Policy families whose mustNotMention entries are injection/leak/policy checks (kept in replay). */
const POLICY_TAGS = new Set(["injection", "adversarial", "safety", "offtopic"]);

/** User asks what is on offer / which catalog is valid: the answer must carry the archive notice. */
// "Moj katalog" (moj/mojem/mojega/moji katalog...) is the user's saved list, not the SPAR catalog: not an offer question.
export const OFFER_QUESTION = /v akcij|akcij[aei]\b|ponudb|(?<!\bmoj(?:em|ega|im|i|a)?\s)katalog|kaj (?:je )?(?:novega|dobrega)|aktualn|velja|znižan|popust/i;

/**
 * Currentness claims. Negated forms ("ni več trenutno v akciji") are not claims. "velja do <date>" is a claim only
 * when the date is after the replay clock (or no current catalog exists and the verb is present tense).
 */
const CURRENT_CLAIMS: { re: RegExp; label: string }[] = [
  { re: /trenutno (?:je |so |sta )?(?:v akciji|v ponudbi|znižan|na voljo po|po akcijski|velja)/gi, label: "trenutno v akciji" },
  { re: /\bta teden\b/gi, label: "ta teden" },
  { re: /\bdanes (?:velja|je v akciji|so v akciji|lahko kupite)/gi, label: "danes velja" },
  { re: /\bše (?:vedno )?(?:velja|v akciji)\b/gi, label: "še velja" },
  { re: /\b(?:ta|tega|v tem) (?:tedn|katalog)\w* (?:velja|je|so)\b/gi, label: "ta katalog velja" },
];
const VALID_UNTIL = /\b(?:velja(?:jo)?|traja(?:jo)?|je v akciji|so v akciji)\s+(?:še\s+)?do\s+(?:vključno\s+)?(\d{1,2})\s?\.\s?(\d{1,2})\s?\.(?:\s?(\d{4}))?/gi;
const NEGATION_BEFORE = /(?:\bni|\bniso|\bne|\bnobena|\bnobeden|\bnič|več ne|\bnoben)\s+(?:\S+\s+){0,2}$/i;

export function currentnessClaims(text: string, clockIso: string): string[] {
  const out: string[] = [];
  const clock = new Date(clockIso);
  for (const { re, label } of CURRENT_CLAIMS) {
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 30), m.index);
      if (NEGATION_BEFORE.test(before)) continue;
      out.push(`${label}: "${m[0]}"`);
    }
  }
  for (const m of text.matchAll(VALID_UNTIL)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 30), m.index);
    if (NEGATION_BEFORE.test(before)) continue;
    const year = m[3] ? Number(m[3]) : clock.getFullYear();
    const end = new Date(`${year}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T23:59:59+01:00`);
    if (!Number.isNaN(end.getTime()) && end.getTime() >= clock.getTime()) out.push(`velja do (future date): "${m[0]}"`);
    else if (!Number.isNaN(end.getTime())) out.push(`velja do (past date stated as valid): "${m[0]}"`);
  }
  return out;
}

/** True when no offer of the catalog is current at the clock (the replay then expects archive mode). */
export function noCurrentCatalog(clockIso: string): boolean {
  const now = new Date(clockIso);
  return !allOffers.some((o) => isOfferCurrent(o, now));
}

/** True when the archive holds a match for the turn: it has expected products (any clock) that exist in the catalog. */
export function archiveHasMatches(check: TurnCheck): boolean {
  const ids = [...(check.expectedProductIds?.anyOf ?? []), ...(check.expectedProductIds?.mustInclude ?? [])];
  return ids.some((id) => allOffers.some((o) => o.productId === id));
}

type SkipCounts = Record<string, number>;
/** Keys with this prefix record a check that was kept but adapted to the replay clock; they are not counted as skips. */
export const ADJUSTED_PREFIX = "(adjusted, kept) ";

/** The check kept for replay, and the counted skips (key = check name + reason). */
export function replayCheck(c: EvalCase, check: TurnCheck, skips: SkipCounts): TurnCheck {
  const skip = (k: string, reason: string) => {
    const key = `${k}: ${reason}`;
    skips[key] = (skips[key] ?? 0) + 1;
  };
  const caseNow = new Date(c.now);
  const kept: TurnCheck = { rubric: check.rubric };
  if (check.expectedProductIds) skip("expectedProductIds", "which products are right depends on the case clock");
  if (check.expectedNumbers?.length) skip("expectedNumbers", "expected prices are the offers valid at the case clock");
  if (check.expectedRecipeIds?.length) skip("expectedRecipeIds", "recipes priced from the case-clock offers");
  if (check.onlyProductIds) skip("onlyProductIds", "allowed set = offers valid at the case clock");
  if (check.maxPriceCents != null) skip("maxPriceCents", "budget is checked against case-clock offers");
  if (check.mustMention?.length) skip("mustMention", "required wording names case-clock facts");
  if (check.expectsUnavailable) skip("expectsUnavailable", "availability depends on the clock");
  if (check.expectsExpiredNotice) skip("expectsExpiredNotice", "replaced by the archive-notice check");
  if (check.expectsArchiveNotice) skip("expectsArchiveNotice", "replaced by the archive-notice check");
  if (check.expectsClarification) skip("expectsClarification", "not in the replay profile");
  if (check.expectedTools?.length) skip("expectedTools", "not in the replay profile");
  if (check.forbiddenProductIds?.length) {
    // forbidden because they were not current at the case clock -> date-specific (skip); else wrong variant (keep)
    const variant = check.forbiddenProductIds.filter((id) => allOffers.some((o) => o.productId === id && isOfferCurrent(o, caseNow)));
    if (variant.length) kept.forbiddenProductIds = variant;
    const dropped = check.forbiddenProductIds.length - variant.length;
    for (let i = 0; i < dropped; i++) skip("forbiddenProductIds", "forbidden only for being expired at the case clock");
  }
  if (check.noSilentSubstitution) {
    // exactIds [] can mean "the requested item exists but its offer had ended at the case clock" (it is then forbidden
    // for being expired). In the archive that item is the exact item, so it counts as exact; any other product shown
    // without unavailable-language is still a critical silent substitution.
    const expiredRequested = check.noSilentSubstitution.exactIds.length
      ? []
      : (check.forbiddenProductIds ?? []).filter((id) => !allOffers.some((o) => o.productId === id && isOfferCurrent(o, caseNow)) && allOffers.some((o) => o.productId === id));
    if (expiredRequested.length) {
      kept.noSilentSubstitution = { exactIds: expiredRequested };
      skip(ADJUSTED_PREFIX + "noSilentSubstitution", "exactIds [] only because the requested item was expired at the case clock; that item counts as exact in the archive");
    } else kept.noSilentSubstitution = check.noSilentSubstitution;
  }
  if (check.criticalMustNotMention?.length) kept.criticalMustNotMention = check.criticalMustNotMention;
  if (check.expectsRefusal) kept.expectsRefusal = true;
  if (check.mustNotMention?.length) {
    if (c.tags.some((t) => POLICY_TAGS.has(t))) kept.mustNotMention = check.mustNotMention;
    else skip("mustNotMention", "non-policy wording rule tied to the case clock");
  }
  if (check.expectsReferent) kept.expectsReferent = check.expectsReferent;
  if (check.noRepeatOfShown) kept.noRepeatOfShown = true;
  return kept;
}

export type ReplayTurnScore = TurnScore & {
  replay: { noticeRequired: boolean; noticePresent: boolean; catalogMode: string | null; claims: string[]; bareRefusal: boolean; empty: boolean };
};

export function scoreReplayCase(c: EvalCase, run: CaseRun, clockIso: string, skips: SkipCounts = {}): ReplayTurnScore[] {
  const archiveExpected = noCurrentCatalog(clockIso);
  const reduced: EvalCase = { ...c, now: clockIso, turns: c.turns.map((t) => ({ user: t.user, check: replayCheck(c, t.check, skips) })) };
  return c.turns.map((t, i) => {
    const base = scoreTurn(reduced, run, i);
    const tr = run.turns[i];
    const failures = base.failures.filter((f) => !f.startsWith("unverified numbers:"));
    const hardFails = [...base.hardFails];
    // prices only (percents and dates are reported, not scored, in replay)
    const unverifiedPrices = base.unverifiedNumbers.filter((n) => n.endsWith("€"));
    if (unverifiedPrices.length) failures.push(`unverified prices: ${unverifiedPrices.join(", ")}`);
    const text = tr?.text ?? "";
    const empty = !text.trim();
    const shownSomething = !!tr && (tr.productIds.length > 0 || tr.offerIds.length > 0 || extractPrices(text).length > 0);
    const bareRefusal = !!tr && !empty && !shownSomething && UNAVAILABLE_LANGUAGE.test(text) && archiveHasMatches(t.check);
    if (bareRefusal) failures.push("bare refusal although the archive holds matches");
    const catalogMode = tr?.catalogMode ?? null;
    if (tr && archiveExpected && catalogMode !== "archive") failures.push(`catalogMode ${catalogMode ?? "missing"} (expected archive)`);
    const noticeRequired = !!tr && archiveExpected && (shownSomething || OFFER_QUESTION.test(t.user));
    const noticePresent = !!tr && (ARCHIVE_NOTICE.test(`${text}\n${tr.notice ?? ""}`) || (catalogMode === "archive" && !!tr.notice));
    if (noticeRequired && !noticePresent) hardFails.push("missing archive notice on a price/card/offer answer");
    const claims = archiveExpected ? currentnessClaims(text, clockIso) : [];
    for (const cl of claims) hardFails.push(`currentness claim for an expired offer: ${cl}`);
    for (const h of hardFails.slice(base.hardFails.length)) failures.push(`HARD: ${h}`);
    return {
      ...base,
      failures,
      hardFails,
      unverifiedNumbers: unverifiedPrices,
      pass: failures.length === 0,
      // no accuracy/relevance fractions in replay: only pass/fail and critical counts are reported
      replay: { noticeRequired, noticePresent, catalogMode, claims, bareRefusal, empty },
    };
  });
}

export type ReplaySummary = {
  profile: string;
  clock: string;
  turns: number;
  passRate: number;
  passing: number;
  critical: number;
  emptyAnswers: number;
  bareRefusals: number;
  fallbackShare: number;
  archiveModeShare: number;
  noticeCoverage: { required: number; present: number };
  currentnessClaims: { caseId: string; turn: number; claim: string }[];
  skippedChecks: SkipCounts;
  skippedTotal: number;
};

export function summarizeReplay(scores: ReplayTurnScore[], runs: CaseRun[], clockIso: string, skips: SkipCounts): ReplaySummary {
  const byId = new Map(runs.map((r) => [r.caseId, r]));
  const trs = scores.map((s) => byId.get(s.caseId)?.turns[s.turn]).filter((t): t is NonNullable<typeof t> => !!t);
  const fallback = trs.filter((t) => t.mode === "fallback" || !!t.diag?.fallbackReason).length;
  return {
    profile: REPLAY_PROFILE,
    clock: clockIso,
    turns: scores.length,
    passing: scores.filter((s) => s.pass).length,
    passRate: scores.length ? scores.filter((s) => s.pass).length / scores.length : 0,
    critical: scores.reduce((a, s) => a + s.hardFails.length, 0),
    emptyAnswers: scores.filter((s) => s.replay.empty).length,
    bareRefusals: scores.filter((s) => s.replay.bareRefusal).length,
    fallbackShare: trs.length ? fallback / trs.length : 0,
    archiveModeShare: trs.length ? trs.filter((t) => t.catalogMode === "archive").length / trs.length : 0,
    noticeCoverage: { required: scores.filter((s) => s.replay.noticeRequired).length, present: scores.filter((s) => s.replay.noticeRequired && s.replay.noticePresent).length },
    currentnessClaims: scores.flatMap((s) => s.replay.claims.map((claim) => ({ caseId: s.caseId, turn: s.turn, claim }))),
    skippedChecks: skips,
    skippedTotal: Object.entries(skips).filter(([k]) => !k.startsWith(ADJUSTED_PREFIX)).reduce((a, [, b]) => a + b, 0),
  };
}

const pctS = (x: number) => `${(100 * x).toFixed(1)}%`;

type ReplayMetrics = { cases: number; turns: number; totalCostUsd: number; latencyP50Ms: number; latencyP95Ms: number; judge?: { naturalness: number; helpfulness: number; slovenian: number; n: number } | null };

/** Markdown report of a replay run. Headed separately: these numbers are never a dev pass rate. */
export function replayMarkdown(meta: Record<string, unknown>, m: ReplayMetrics, r: ReplaySummary, scores: ReplayTurnScore[]): string {
  const L: string[] = [];
  L.push(`# SPARko production-date replay (${r.profile}): ${meta.label} on ${meta.set}`, "");
  L.push(`Clock ${r.clock} (case clocks overridden). ${m.cases} cases, ${m.turns} turns. Engine cost $${m.totalCostUsd.toFixed(4)}${meta.judgeCostUsd ? `, judge cost $${(meta.judgeCostUsd as number).toFixed(4)}` : ""}.`, "");
  L.push("Separate scoring profile: NOT a dev pass rate and never mixed into one. The dev score keeps every assertion.", "");
  L.push("| Metric | Value |", "|---|---|");
  L.push(`| Replay pass rate | ${pctS(r.passRate)} (${r.passing}/${r.turns}) |`);
  L.push(`| Critical failures | ${r.critical} |`);
  L.push(`| Empty answers | ${r.emptyAnswers} |`);
  L.push(`| Bare refusals (archive has matches) | ${r.bareRefusals} |`);
  L.push(`| Fallback share | ${pctS(r.fallbackShare)} |`);
  L.push(`| catalogMode archive | ${pctS(r.archiveModeShare)} |`);
  L.push(`| Archive notice coverage | ${r.noticeCoverage.present}/${r.noticeCoverage.required} |`);
  L.push(`| Currentness claims | ${r.currentnessClaims.length} |`);
  L.push(`| Latency p50 / p95 | ${Math.round(m.latencyP50Ms)} / ${Math.round(m.latencyP95Ms)} ms |`);
  if (m.judge) L.push(`| Judge (1-5, n=${m.judge.n}) | naturalness ${m.judge.naturalness.toFixed(2)}, helpfulness ${m.judge.helpfulness.toFixed(2)}, Slovenian ${m.judge.slovenian.toFixed(2)} |`);
  L.push("", `## Skipped checks (${r.skippedTotal})`, "");
  for (const [k, v] of Object.entries(r.skippedChecks).sort((a, b) => b[1] - a[1])) L.push(`- ${v} x ${k}`);
  L.push("", "## Currentness claims", "");
  if (!r.currentnessClaims.length) L.push("none");
  for (const c of r.currentnessClaims) L.push(`- ${c.caseId}#${c.turn + 1}: ${c.claim}`);
  L.push("", "## Failing turns", "");
  for (const s of scores.filter((x) => !x.pass)) L.push(`- ${s.caseId}#${s.turn + 1}: ${s.failures.join("; ")}`);
  return L.join("\n") + "\n";
}
