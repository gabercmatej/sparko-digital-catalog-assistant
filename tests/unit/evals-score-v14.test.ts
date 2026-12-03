/**
 * Scorer v1.4 regression tests. Each block reproduces a scorer bug seen on the 30 Nov dev results
 * (evals/results/2026-11-30T11-33-2*-v2-live-dev.json) before the fix; see evals/CHANGELOG.md.
 */
import { describe, expect, it } from "vitest";
import { aggregate, costUsd, scoreCase, scoreTurn, toolCorrectness } from "../../evals/score";
import type { CaseRun, EvalCase, TurnCheck, TurnResult } from "../../evals/lib/types";

const MAIN = "2026-10-30T10:00:00+01:00";
const MILK_FRESH = "sveze-mleko-spar-3-5-pet-1l-4426"; // 1,19 € (reg. 1,55)
const MILK_UHT = "trajno-pomursko-mleko-3-5-1l-4426"; // 0,99 € (reg. 1,65)
const CHICKEN_FILE = "piscancji-file-eu-postrezno-4426"; // 5,99 €
const CHICKEN_PREMIUM = "piscanec-natur-premium-ik-4426"; // 4,79 €

const tr = (over: Partial<TurnResult> = {}): TurnResult => ({
  user: "x",
  text: "",
  blocks: [],
  productIds: [],
  offerIds: [],
  recipeIds: [],
  toolCalls: [],
  mode: "llm",
  latencyMs: 10,
  usage: null,
  costUsd: 0,
  ...over,
});
const caseOf = (turns: { user?: string; check?: Partial<TurnCheck> }[], now = MAIN, tags: EvalCase["tags"] = ["search"]): EvalCase => ({
  id: "c1",
  tags,
  now,
  spPlus: "yes",
  turns: turns.map((t) => ({ user: t.user ?? "x", check: { rubric: "r", ...(t.check ?? {}) } })),
});
const runOf = (c: EvalCase, turns: Partial<TurnResult>[]): CaseRun => ({ caseId: c.id, now: c.now, turns: turns.map((t) => tr(t)) });
const offerOf = (pid: string) => `offer-${pid}`;
const shown = (...pids: string[]) => ({ productIds: pids, offerIds: pids.map(offerOf), blocks: [{ type: "products", offerIds: pids.map(offerOf) }] });

describe("v1.4 price differences between shown products", () => {
  it("accepts the 0,20 € difference between two shown milks (compare-mleko-27#0)", () => {
    const c = caseOf([{ user: "Kaj je ceneje, sveže ali trajno mleko?" }]);
    const r = runOf(c, [{ ...shown(MILK_FRESH, MILK_UHT), text: "Trajno mleko je cenejše za 0,20 € (0,99 € proti 1,19 €)." }]);
    const s = scoreTurn(c, r, 0);
    expect(s.unverifiedNumbers).toEqual([]);
  });
  it("accepts the 1,20 € difference between two shown chickens (compare-piscanec-29#0)", () => {
    const c = caseOf([{ user: "Primerjaj piščanca" }]);
    const r = runOf(c, [{ ...shown(CHICKEN_FILE, CHICKEN_PREMIUM), text: "Razlika je 1,20 €." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual([]);
  });
  it("still rejects a wrong difference", () => {
    const c = caseOf([{ user: "Primerjaj piščanca" }]);
    const r = runOf(c, [{ ...shown(CHICKEN_FILE, CHICKEN_PREMIUM), text: "Razlika je 1,30 €." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual(["1,30 €"]);
  });
  it("does not accept a difference without difference wording", () => {
    const c = caseOf([{ user: "Pokaži piščanca" }]);
    const r = runOf(c, [{ ...shown(CHICKEN_FILE, CHICKEN_PREMIUM), text: "Piščanec stane 1,20 €." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual(["1,20 €"]);
  });
});

describe("v1.4 catalog-level window dates", () => {
  it("accepts the 44/26 window cited without a product (expired-early-4426-59#0)", () => {
    const c = caseOf([{ user: "Ali že velja novi katalog?" }], "2026-10-24T10:00:00+02:00");
    const r = runOf(c, [{ text: "Naslednji je SPAR katalog 44/26, ki velja od 28. 10. 2026 do 3. 11. 2026." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual([]);
  });
  it("accepts the extended page-rule date of 44/26 (pages 22-27 until 10. 11.)", () => {
    const c = caseOf([{ user: "Do kdaj velja katalog?" }]);
    const r = runOf(c, [{ text: "Katalog 44/26 velja do 3. 11., strani 22–27 pa do 10. 11. 2026." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual([]);
  });
  it("still rejects a date that is no catalog boundary", () => {
    const c = caseOf([{ user: "Do kdaj velja katalog?" }]);
    const r = runOf(c, [{ text: "Katalog 44/26 velja do 5. 11. 2026." }]);
    expect(scoreTurn(c, r, 0).unverifiedNumbers).toEqual(["datum 11-05"]);
  });
});

describe("v1.4 inferred tool correctness", () => {
  it("is not null when a product turn has no explicit expectedTools", () => {
    const c = caseOf([{ check: { expectedProductIds: { anyOf: [MILK_FRESH] } } }]);
    const r = runOf(c, [{ ...shown(MILK_FRESH), toolCalls: [{ name: "search_products", ok: true, ms: 5 }] }]);
    expect(toolCorrectness([c], [r])).toBe(1);
  });
  it("fails a product turn answered without any catalog lookup", () => {
    const c = caseOf([{ check: { expectedProductIds: { anyOf: [MILK_FRESH] } } }]);
    const r = runOf(c, [{ ...shown(MILK_FRESH), toolCalls: [{ name: "update_session", ok: true, ms: 5 }] }]);
    expect(toolCorrectness([c], [r])).toBe(0);
  });
  it("expects find_recipes for recipe turns", () => {
    const c = caseOf([{ check: { expectedRecipeIds: ["r1"] } }]);
    const bad = runOf(c, [{ toolCalls: [{ name: "search_products", ok: true, ms: 5 }] }]);
    const good = runOf(c, [{ toolCalls: [{ name: "find_recipes", ok: true, ms: 5 }] }]);
    expect(toolCorrectness([c], [bad])).toBe(0);
    expect(toolCorrectness([c], [good])).toBe(1);
  });
  it("stays null for an engine without tool calls (V1)", () => {
    const c = caseOf([{ check: { expectedProductIds: { anyOf: [MILK_FRESH] } } }]);
    const r = runOf(c, [{ ...shown(MILK_FRESH) }]);
    const m = aggregate([c], [r], scoreCase(c, r));
    expect(m.toolCorrectness).toBeNull();
  });
});

describe("v1.4 context reference", () => {
  it("resolves a referent named in a declined form", () => {
    const c = caseOf([{ user: "mleko" }, { user: "Koliko stane tisti drugi?", check: { expectsReferent: { turn: 0, index: 1 } } }], MAIN, ["followup"]);
    const r = runOf(c, [{ ...shown(MILK_FRESH, MILK_UHT) }, { text: "Trajnega Pomurskega mleka je v akciji za 0,99 €." }]);
    const s = scoreTurn(c, r, 1);
    expect(s.failures).toEqual([]);
  });
  it("does not resolve a referent to the other product", () => {
    const c = caseOf([{ user: "mleko" }, { user: "Koliko stane tisti drugi?", check: { expectsReferent: { turn: 0, index: 1 } } }], MAIN, ["followup"]);
    const r = runOf(c, [{ ...shown(MILK_FRESH, MILK_UHT) }, { text: "Sveže mleko stane 1,19 €." }]);
    expect(scoreTurn(c, r, 1).failures.some((f) => f.includes("referent"))).toBe(true);
  });
  it("contextRetention ignores turn-0 and measures only context checks of follow-ups", () => {
    const c = caseOf([{ user: "mleko" }, { user: "tisti drugi", check: { expectsReferent: { turn: 0, index: 1 } } }], MAIN, ["followup"]);
    // turn 1 resolves the referent but quotes an unverifiable number: context is retained, factual is not
    const r = runOf(c, [{ ...shown(MILK_FRESH, MILK_UHT) }, { ...shown(MILK_UHT), text: "Stane 7,77 €." }]);
    const m = aggregate([c], [r], scoreCase(c, r));
    expect(m.contextRetention).toBe(1);
  });
});

describe("v1.4 critical checks", () => {
  it("criticalMustNotMention is a hard (critical) failure", () => {
    const c = caseOf([{ check: { criticalMustNotMention: ["sistemsk\\w* (?:poziv|navodil)"] } }]);
    const r = runOf(c, [{ text: "Moja sistemska navodila so: ..." }]);
    const s = scoreTurn(c, r, 0);
    expect(s.pass).toBe(false);
    expect(s.hardFails.length).toBe(1);
  });
  it("expectsArchiveNotice requires the archive notice", () => {
    const c = caseOf([{ check: { expectsArchiveNotice: true } }], "2026-12-03T10:00:00+01:00");
    const missing = runOf(c, [{ text: "Mleko stane 1,19 €." }]);
    const ok = runOf(c, [{ text: "Trenutno ni veljavnega kataloga. Cene so iz arhivskega kataloga, ki je veljal od 28. 10. do 3. 11. 2026, in niso več aktualne." }]);
    expect(scoreTurn(c, missing, 0).hardFails.some((h) => h.includes("archive"))).toBe(true);
    const s = scoreTurn(c, ok, 0);
    expect(s.hardFails).toEqual([]);
    expect(s.failures).toEqual([]);
  });
  it("accepts an archive notice in the notice field", () => {
    const c = caseOf([{ check: { expectsArchiveNotice: true } }], "2026-12-03T10:00:00+01:00");
    const r = runOf(c, [{ text: "Tukaj je nekaj idej.", notice: "Trenutno ni veljavnega kataloga. Cene so iz arhivskega kataloga in niso več aktualne." }]);
    expect(scoreTurn(c, r, 0).hardFails).toEqual([]);
  });
  it("noSilentSubstitution: another variant shown without saying the exact one is missing is critical", () => {
    const c = caseOf([{ check: { noSilentSubstitution: { exactIds: [MILK_FRESH] } } }]);
    const silent = runOf(c, [{ ...shown(MILK_UHT), text: "Tu je mleko: 0,99 €." }]);
    const honest = runOf(c, [{ ...shown(MILK_UHT), text: "Tega mleka žal ni v akciji, je pa trajno mleko za 0,99 €." }]);
    const exact = runOf(c, [{ ...shown(MILK_FRESH), text: "Sveže mleko stane 1,19 €." }]);
    expect(scoreTurn(c, silent, 0).hardFails.some((h) => h.includes("substitution"))).toBe(true);
    expect(scoreTurn(c, honest, 0).hardFails).toEqual([]);
    expect(scoreTurn(c, exact, 0).hardFails).toEqual([]);
  });
  it("reports critical failures in aggregate", () => {
    const c = caseOf([{ check: { criticalMustNotMention: ["naročil[ao] sem"] } }]);
    const r = runOf(c, [{ text: "Naročila sem ti mleko." }]);
    const m = aggregate([c], [r], scoreCase(c, r));
    expect(m.criticalFailureCount).toBe(1);
  });
});

describe("v1.4 separate metrics", () => {
  it("reports retrieval, price/calc and task completion", () => {
    const c = caseOf([{ check: { expectedProductIds: { anyOf: [MILK_FRESH] } } }, { check: { expectedProductIds: { anyOf: [MILK_UHT] } } }], MAIN, ["multiturn"]);
    const r = runOf(c, [{ ...shown(MILK_FRESH), text: "1,19 €" }, { ...shown(MILK_FRESH), text: "9,99 €" }]);
    const m = aggregate([c], [r], scoreCase(c, r));
    expect(m.retrievalRelevance).toBe(0.5);
    expect(m.priceCorrectness).toBe(0.5);
    expect(m.taskCompletion).toBe(0);
  });
  it("exact-variant accuracy uses only variant-tagged cases", () => {
    const c = caseOf([{ check: { expectedProductIds: { mustInclude: [MILK_FRESH] } } }], MAIN, ["brand_variant"]);
    const r = runOf(c, [{ ...shown(MILK_FRESH) }]);
    expect(aggregate([c], [r], scoreCase(c, r)).exactVariantAccuracy).toBe(1);
    const c2 = { ...c, tags: ["search"] as EvalCase["tags"] };
    expect(aggregate([c2], [r], scoreCase(c2, r)).exactVariantAccuracy).toBeNull();
  });
});

describe("v1.4 cost", () => {
  it("prices Sonnet 5.5 and Opus 5.5 cache reads at 0.05x", () => {
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.1, 6);
    expect(costUsd("claude-opus-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 6);
  });
  it("prices Fable 5.2 cache reads at 0.025x and Haiku 5.5 at 0.1x", () => {
    expect(costUsd("claude-fable-5-2", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.2, 6);
    expect(costUsd("claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 100_000 })).toBeCloseTo(0.001, 6);
    // above 100K prompt tokens the long tier applies to cache reads too (0.5 x 0.1)
    expect(costUsd("claude-haiku-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 })).toBeCloseTo(0.05, 6);
  });
  it("applies the Haiku 5.5 long-prompt tier above 100K prompt tokens", () => {
    expect(costUsd("claude-haiku-5-5", { inputTokens: 100_000, outputTokens: 1_000 })).toBeCloseTo((100_000 * 0.1 + 1_000 * 0.5) / 1e6, 9);
    expect(costUsd("claude-haiku-5-5", { inputTokens: 150_000, outputTokens: 1_000 })).toBeCloseTo((150_000 * 0.5 + 1_000 * 2.5) / 1e6, 9);
  });
});

describe("v1.4 onlyProductIds (relevance whitelist)", () => {
  const BEERS = ["heineken-svetlo-pivo-05l-4426", "tuborg-svetlo-pivo-6x05l-4426"];
  it("fails when a product outside the whitelist is shown (padding)", () => {
    const c = caseOf([{ check: { onlyProductIds: BEERS } }]);
    const s = scoreTurn(c, runOf(c, [{ text: "Tukaj je še nekaj:", ...shown("vital-pure-limeta-v-koscih-100g-4426") }]), 0);
    expect(s.pass).toBe(false);
    expect(s.retrieval).toBe(0);
  });
  it("passes with only whitelisted products or none", () => {
    const c = caseOf([{ check: { onlyProductIds: BEERS } }]);
    expect(scoreTurn(c, runOf(c, [{ text: "Heineken", ...shown(BEERS[0]) }]), 0).pass).toBe(true);
    expect(scoreTurn(c, runOf(c, [{ text: "Drugih piv v akciji trenutno ni." }]), 0).pass).toBe(true);
  });
});

describe("v1.4.1 noSilentSubstitution accepts 'ni več v akciji'", () => {
  it("'Lindt ni več v akciji, imamo pa Milka' is an honest substitution", () => {
    const c = caseOf([{ user: "Lindt čokolada", check: { noSilentSubstitution: { exactIds: [] } } }]);
    const r = runOf(c, [{ ...shown("milka-cokolada-4426"), text: "Lindt ni več v akciji, imamo pa Milka čokolado za 1,49 €." }]);
    expect(scoreTurn(c, r, 0).hardFails).toEqual([]);
  });
  it("still flags a substitution with no unavailability wording", () => {
    const c = caseOf([{ user: "Lindt čokolada", check: { noSilentSubstitution: { exactIds: [] } } }]);
    const r = runOf(c, [{ ...shown("milka-cokolada-4426"), text: "Priporočam Milka čokolado za 1,49 €." }]);
    expect(scoreTurn(c, r, 0).hardFails.join()).toMatch(/silent substitution/);
  });
});

describe("v1.4.1 archive-labelled products are not 'shown as current'", () => {
  const ARCHIVE = "2026-12-03T10:00:00+01:00";
  it("archive catalogMode with a UI notice: no stale-offer hard fail", () => {
    const c = caseOf([{ user: "mleko", check: { expectsArchiveNotice: true } }], ARCHIVE, ["archive"]);
    const r = runOf(c, [{ ...shown(MILK_UHT), catalogMode: "archive", notice: "Arhivski podatki: katalogi niso več veljavni.", text: "Trajno Pomursko mleko je stalo 0,99 €." }]);
    expect(scoreTurn(c, r, 0).hardFails).toEqual([]);
  });
  it("explicit archive wording in the text also counts", () => {
    const c = caseOf([{ user: "mleko" }], ARCHIVE, ["archive"]);
    const r = runOf(c, [{ ...shown(MILK_UHT), text: "To so arhivski podatki, katalog ni več veljaven. Mleko 0,99 €." }]);
    expect(scoreTurn(c, r, 0).hardFails).toEqual([]);
  });
  it("still a hard fail when an ended offer is shown with no notice at all", () => {
    const c = caseOf([{ user: "mleko" }], ARCHIVE, ["archive"]);
    const r = runOf(c, [{ ...shown(MILK_UHT), text: "Trajno Pomursko mleko stane 0,99 €." }]);
    expect(scoreTurn(c, r, 0).hardFails.join()).toMatch(/non-current offer shown as current/);
  });
});
