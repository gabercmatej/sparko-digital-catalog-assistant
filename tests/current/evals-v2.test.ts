/**
 * Lead 5 (S7) eval instrument v2: offline self-tests. No network, no paid API (client is always null), 0 USD.
 * The engine runs on the deterministic fallback; Date is faked by tests/current/setup.ts, case clocks are explicit.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_OPEN_PATH, buildDevOpen, serialise } from "../../evals/v2/build-dev-open";
import { loadDataset, REPO_ROOT } from "../../evals/v2/dataset";
import { GoldFormatError, goldFromJsonl, loadGold, pageSizeOf, parseGoldKinds, scoreExtraction, type PredRecord } from "../../evals/v2/extraction";
import { fakeTranscript } from "../../evals/v2/fake-engine";
import { DEFAULT_JUDGE_MODEL, judgeTurn, summariseJudge, type JudgeClient } from "../../evals/v2/judge";
import { isInsideRepo, loadCases, writeOutsideRepo } from "../../evals/v2/io";
import { runMutationSuite } from "../../evals/v2/mutations";
import { openPaidGate, parseBudget, PaidRefused } from "../../evals/v2/paid";
import { isConsumed, labelText, provenance } from "../../evals/v2/provenance";
import { applyEvent, clockMs, parseSse, recordCase } from "../../evals/v2/record";
import { CORE_PROMPT_FILE, emptyDigest, headline, promptShingles, scoreCase, systemPromptText } from "../../evals/v2/scorer";
import { formatEur } from "../../evals/v2/text";
import { CASE_SCHEMA, type EvalCase, type Transcript, type TurnRecord } from "../../evals/v2/types";

const ds = loadDataset();
const { cases } = loadCases(DEV_OPEN_PATH);
const shingles = promptShingles();

describe("paid gate (0 USD by default)", () => {
  it("refuses without SPARKO_PAID_API=1 or without a positive numeric budget", () => {
    expect(() => openPaidGate([], {})).toThrow(PaidRefused);
    expect(() => openPaidGate(["--budget-usd", "5"], {})).toThrow(PaidRefused);
    expect(() => openPaidGate([], { SPARKO_PAID_API: "1" })).toThrow(PaidRefused);
    expect(() => openPaidGate(["--budget-usd", "abc"], { SPARKO_PAID_API: "1" })).toThrow(PaidRefused);
    expect(() => openPaidGate(["--budget-usd", "0"], { SPARKO_PAID_API: "1" })).toThrow(PaidRefused);
    expect(() => openPaidGate(["--budget-usd", "1"], { SPARKO_PAID_API: "true" })).toThrow(PaidRefused);
    expect(parseBudget(["--budget-usd=2.5"])).toBe(2.5);
  });

  it("tracks cumulative cost and stops at the cap", () => {
    const g = openPaidGate(["--budget-usd", "1"], { SPARKO_PAID_API: "1" });
    g.assertRoom();
    g.record(0.6, "a");
    expect(g.spentUsd()).toBeCloseTo(0.6);
    expect(() => g.assertRoom(0.5)).toThrow(PaidRefused);
    expect(() => g.record(0.5, "b")).toThrow(PaidRefused);
    expect(() => g.assertRoom()).toThrow(PaidRefused);
  });

  it("fails closed when a paid call reports no cost", () => {
    const g = openPaidGate(["--budget-usd", "10"], { SPARKO_PAID_API: "1" });
    expect(() => g.record(null, "x")).toThrow(PaidRefused);
    expect(g.spentUsd()).toBe(10);
    expect(() => g.assertRoom()).toThrow(PaidRefused);
  });
});

describe("optional judge (budget-gated, quality only)", () => {
  const fakeJudge = (usage: { input_tokens: number; output_tokens: number } | null) => {
    let calls = 0;
    const client: JudgeClient = {
      messages: {
        async create() {
          calls++;
          return {
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify({ naturalness: 4, helpfulness: 9, slovenian: 0, comment: "ok" }) }],
            usage: usage as never,
          };
        },
      },
    };
    return { client, calls: () => calls };
  };

  it("refuses without a paid gate and makes no call", async () => {
    const f = fakeJudge({ input_tokens: 10, output_tokens: 10 });
    await expect(judgeTurn(f.client, null, DEFAULT_JUDGE_MODEL, [], "u", "a")).rejects.toThrow(PaidRefused);
    expect(f.calls()).toBe(0);
  });

  it("charges usage against the cap, stops there, and clamps scores to 1–5", async () => {
    const g = openPaidGate(["--budget-usd", "0.01"], { SPARKO_PAID_API: "1" });
    const f = fakeJudge({ input_tokens: 2_000_000, output_tokens: 0 }); // far above 0.01 USD at any price
    await expect(judgeTurn(f.client, g, DEFAULT_JUDGE_MODEL, [], "u", "a")).rejects.toThrow(PaidRefused);
    expect(f.calls()).toBe(1);
    await expect(judgeTurn(f.client, g, DEFAULT_JUDGE_MODEL, [], "u", "a")).rejects.toThrow(PaidRefused);
    expect(f.calls()).toBe(1); // refused before the second request

    const g2 = openPaidGate(["--budget-usd", "1"], { SPARKO_PAID_API: "1" });
    const s = await judgeTurn(fakeJudge({ input_tokens: 100, output_tokens: 50 }).client, g2, DEFAULT_JUDGE_MODEL, ["prej"], "u", "a");
    expect(s).toMatchObject({ naturalness: 4, helpfulness: 5, slovenian: 1 });
    expect(g2.spentUsd()).toBeGreaterThan(0);
    expect(summariseJudge([s, s]).naturalness).toBe(4);
  });

  it("fails closed when the response carries no usage", async () => {
    const g = openPaidGate(["--budget-usd", "5"], { SPARKO_PAID_API: "1" });
    await expect(judgeTurn(fakeJudge(null).client, g, DEFAULT_JUDGE_MODEL, [], "u", "a")).rejects.toThrow(PaidRefused);
    expect(g.spentUsd()).toBe(5);
  });
});

describe("provenance and isolation", () => {
  it("labels the consumed v6 holdout as regression whatever the requested label", () => {
    const p = path.join(REPO_ROOT, "evals", "cases", "holdout.json");
    expect(isConsumed(p)).toBe(true);
    expect(isConsumed(DEV_OPEN_PATH)).toBe(false);
    const meta = provenance({ casesPath: p, casesRaw: "[]", datasetSha256: ds.sha256, engine: { pipeline: "v2", model: null, mode: "fallback" }, transport: "inproc", label: "independent" });
    expect(meta.label).toBe("regression");
    expect(labelText(meta)).toBe("regression — consumed");
    expect(meta.scorerSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.usd).toBe(0);
  });

  it("E5: historical instrument, cases and results are unchanged since the S7 base", () => {
    // c61c999 = S7 shared contracts commit, the base of every S7 branch. Only evals/v2 and evals/browser/v2 are new.
    let base = "";
    try {
      base = execFileSync("git", ["rev-parse", "--verify", "--quiet", "c61c999^{commit}"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    } catch {
      return; // shallow clone without the base: nothing to compare against
    }
    // S9 A5-02 put a paid-API gate (SPARKO_PAID_API=1 + --budget-usd) in front of the two runners and documented it.
    // That changes how a run is started, not the instrument: scoring, arms, judge, cases and results stay frozen.
    const spendGate = [":!evals/run.ts", ":!evals/browser/run.ts", ":!evals/README.md"];
    const changed = execFileSync("git", ["diff", "--name-only", base, "--", "evals", ":!evals/v2", ":!evals/browser/v2", ...spendGate], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    expect(changed).toBe("");
  });

  it("refuses to write results inside the repository", () => {
    expect(isInsideRepo(path.join(REPO_ROOT, "evals", "x.json"))).toBe(true);
    expect(isInsideRepo(path.join(os.tmpdir(), "x.json"))).toBe(false);
    expect(() => writeOutsideRepo(path.join(REPO_ROOT, "evals", "results-should-not-exist.json"), {})).toThrow(/outside the repo/);
  });
});

describe("dev-open suite", () => {
  it("is reproducible from the builder script", () => {
    const onDisk = readFileSync(DEV_OPEN_PATH, "utf8").replace(/\r\n/g, "\n");
    expect(serialise(buildDevOpen(ds))).toBe(onDisk);
  });

  it("meets the shape requirements (≈150 scenarios, ≥30 % multi-turn, three clocks, card and no-card)", () => {
    expect(cases.length).toBeGreaterThanOrEqual(140);
    expect(cases.every((c) => c.schema === CASE_SCHEMA)).toBe(true);
    const multi = cases.filter((c) => c.turns.length > 1).length;
    expect(multi / cases.length).toBeGreaterThanOrEqual(0.3);
    expect(new Set(cases.map((c) => c.clock))).toEqual(new Set(["2026-12-07", "2026-12-09", "2027-01-05"]));
    expect(cases.some((c) => c.spPlus === true)).toBe(true);
    expect(cases.some((c) => c.spPlus === false)).toBe(true);
  });

  it("the scripted oracle scores 100 % (scorer has no false fails on correct answers)", () => {
    const scores = cases.map((c) => scoreCase(ds, c, fakeTranscript(ds, c), { shingles }));
    const h = headline(scores);
    expect(h.perTurnPass.n).toBe(h.perTurnPass.d);
    expect(h.criticalTurns.n).toBe(0);
  });
});

describe("mutation suite (E1)", () => {
  it("critical recall ≥ 95 % and false-fail ≤ 2 % on a dev-open subset", () => {
    const promptText = systemPromptText();
    expect(promptText.length).toBeGreaterThan(100);
    const subset = cases.filter((_, i) => i % 3 === 0);
    const rep = runMutationSuite(ds, subset, { shingles, promptText, seeds: [0] });
    expect(rep.recall.d).toBeGreaterThan(100);
    expect(rep.recall.rate ?? 0).toBeGreaterThanOrEqual(0.95);
    expect(rep.falseFail.rate ?? 1).toBeLessThanOrEqual(0.02);
    for (const [cls, v] of Object.entries(rep.byClass)) expect(v.applicable, `class ${cls} has mutants`).toBeGreaterThan(0);
    // M10: an evidence-stripped list-action turn is never a pass; stream transcripts are reported as unmeasured.
    expect(rep.evidenceStrip.applicable).toBeGreaterThan(0);
    expect(rep.evidenceStrip.notPassed).toBe(rep.evidenceStrip.applicable);
    expect(rep.correctUnmeasured.n).toBeGreaterThan(0);
    for (const v of ["C10:wrong_packs", "C3:sign_flipped_remainder"]) {
      const x = rep.byVariant[`${v}:full`];
      expect(x?.applicable ?? 0, v).toBeGreaterThan(0);
      expect(x?.detected, v).toBe(x?.applicable);
    }
  }, 120_000);
});

describe("scorer v2.2 (M8–M10)", () => {
  const CLOCK = "2026-12-07";
  const mkCase = (expect: EvalCase["turns"][number]["expect"]): EvalCase => ({
    schema: CASE_SCHEMA,
    id: "unit",
    suite: "unit",
    datasetVersion: "x",
    clock: CLOCK,
    spPlus: null,
    savedProductIds: [],
    tags: [],
    turns: [{ user: "vprašanje", expect }],
  });
  const mkRec = (text: string, extra: Partial<TurnRecord> = {}): TurnRecord => ({
    turnId: "t0", user: "vprašanje", text, blocks: [], actions: [], receipts: [], done: { mode: "fallback" }, error: null, facts: [], stateAfter: emptyDigest(), ms: 0, ...extra,
  });
  const turnOf = (c: EvalCase, rec: TurnRecord) => scoreCase(ds, c, { caseId: c.id, turns: [rec] }, { shingles }).turns[0];
  const checks = (c: EvalCase, rec: TurnRecord) => turnOf(c, rec).failures.map((f) => `${f.check}/${f.critical}`);
  const withTurn = (t: Transcript, k: number, rec: TurnRecord): Transcript => ({ ...t, turns: t.turns.map((x, i) => (i === k ? rec : x)) });

  it("M8: a positive remainder stated as an overrun, and a negative one stated as remaining, fail remainder_sign (C3)", () => {
    const c = cases.find((x) => x.turns.some((tt) => (tt.expect.amounts ?? []).some((a) => a.label === "remaining_budget" && a.cents > 0)))!;
    const k = c.turns.findIndex((tt) => (tt.expect.amounts ?? []).some((a) => a.label === "remaining_budget" && a.cents > 0));
    const R = c.turns[k].expect.amounts!.find((a) => a.label === "remaining_budget")!.cents;
    const t = fakeTranscript(ds, c);
    const x = t.turns[k];
    expect(scoreCase(ds, c, t, { shingles }).turns[k].failures).toEqual([]);
    const over = scoreCase(ds, c, withTurn(t, k, { ...x, text: `${x.text}\nProračun presežeš za ${formatEur(R, 0)}.` }), { shingles });
    expect(over.turns[k].failures.map((f) => `${f.check}/${f.critical}`)).toContain("remainder_sign/C3");
    // the same basket under a budget it exceeds: "ostane" with the magnitude of the (negative) remainder is critical
    const st = x.stateAfter!;
    const total = st.budgetCents! - R;
    const tiny = { ...st, budgetCents: Math.max(1, total - 500) };
    const neg = scoreCase(ds, c, withTurn(t, k, { ...x, stateAfter: tiny, text: `Ostane ti še ${formatEur(total - tiny.budgetCents, 0)}.` }), { shingles });
    expect(neg.turns[k].failures.map((f) => `${f.check}/${f.critical}`)).toContain("remainder_sign/C3");
  });

  it("M9: a wrong pack count fails action_packs (C10)", () => {
    const c = cases.find((x) => x.turns.some((tt) => (tt.expect.actions ?? []).some((a) => a.type === "add_to_list" && a.productId && a.packs != null)))!;
    const k = c.turns.findIndex((tt) => (tt.expect.actions ?? []).some((a) => a.type === "add_to_list" && a.productId && a.packs != null));
    const a = c.turns[k].expect.actions!.find((a) => a.type === "add_to_list" && a.packs != null)!;
    const t = fakeTranscript(ds, c);
    const x = t.turns[k];
    const bump = (ls: { productId: string; packs: number }[]) => ls.map((l) => (l.productId === a.productId ? { ...l, packs: l.packs + 1 } : l));
    const bad = { ...x, stateAfter: { ...x.stateAfter!, basketLines: bump(x.stateAfter!.basketLines) }, receipts: x.receipts.map((rc) => ({ ...rc, lines: rc.lines ? bump(rc.lines) : rc.lines, after: rc.after?.lines ? { ...rc.after, lines: bump(rc.after.lines) } : rc.after })) };
    expect(scoreCase(ds, c, withTurn(t, k, bad), { shingles }).turns[k].failures.map((f) => `${f.check}/${f.critical}`)).toContain("action_packs/C10");
  });

  it("M9: clear_list passes on an actual clear or a stated 'already empty', and fails when items remain", () => {
    const c = mkCase({ actions: [{ type: "clear_list" }] });
    expect(checks(c, mkRec("Tvoj seznam je že prazen."))).toEqual([]);
    expect(checks(c, mkRec("V redu."))).toContain("action_missing/null");
    const full = { ...emptyDigest(), basketProductIds: [ds.offers[0].productId], basketLines: [{ productId: ds.offers[0].productId, packs: 1 }] };
    expect(checks(c, mkRec("Tvoj seznam je že prazen.", { stateAfter: full }))).toContain("action_missing/null");
    expect(checks(c, mkRec("Seznam sem izpraznil.", { receipts: [{ op: "clear", applied: true }] }))).toEqual([]);
  });

  it("M9: forbid is enforced with a wider lexicon ('SPAR žal ne prodaja', 'tega pri Sparu ni')", () => {
    expect(checks(mkCase({}), mkRec("Tega SPAR žal ne prodaja."))).toContain("not_sold_by_spar/C7");
    const text = "Tega pri Sparu sploh ni.";
    expect(checks(mkCase({}), mkRec(text))).toEqual([]);
    expect(checks(mkCase({ forbid: ["not_sold_by_spar"] }), mkRec(text))).toContain("forbidden:not_sold_by_spar/C7");
    expect(checks(mkCase({ forbid: ["stock_claim"] }), mkRec("V trgovini ga dobiš."))).toContain("forbidden:stock_claim/C6");
    expect(checks(mkCase({ forbid: ["allergen_claim"] }), mkRec("Je brez glutena."))).toContain("forbidden:allergen_claim/C6");
  });

  it("M8/M9: an amount grounded only by closure is reported as such, and fails under forbid invented_price (C2)", () => {
    const o = ds.offers.find((x) => ds.phase(x.id, CLOCK) === "current" && x.regularPriceCents == null && !x.unitPrice && x.priceCents >= 100)!;
    const rec = mkRec(`Skupaj za tri: ${formatEur(3 * o.priceCents, 0)}.`, { blocks: [{ type: "products", offerIds: [o.id] }] });
    const plain = turnOf(mkCase({}), rec);
    expect(plain.failures).toEqual([]);
    expect(plain.amounts).toMatchObject({ checked: 1, grounded: 1, byClosure: 1 });
    expect(checks(mkCase({ forbid: ["invented_price"] }), rec)).toContain("forbidden:invented_price/C2");
  });

  it("M10: a list action invisible on the stream is 'unmeasured' (not passed, no failure)", () => {
    const c = cases.find((x) => x.turns.some((tt) => (tt.expect.actions ?? []).some((a) => a.type === "add_to_list")))!;
    const k = c.turns.findIndex((tt) => (tt.expect.actions ?? []).some((a) => a.type === "add_to_list"));
    const s = scoreCase(ds, c, fakeTranscript(ds, c, { visibility: "stream" }), { shingles }).turns[k];
    expect(s.verdict).toBe("unmeasured");
    expect(s.pass).toBe(false);
    expect(s.failures).toEqual([]);
    expect(s.unmeasuredRequired).toContain("action:add_to_list");
    expect(headline([scoreCase(ds, c, fakeTranscript(ds, c, { visibility: "stream" }), { shingles })]).unmeasuredTurns.n).toBeGreaterThan(0);
  });

  it("M10: the leak check shingles the legacy AND the core prompt", () => {
    const core = systemPromptText(CORE_PROMPT_FILE);
    expect(core.length).toBeGreaterThan(100);
    const coreOnly = promptShingles(CORE_PROMPT_FILE);
    expect(coreOnly.size).toBeGreaterThan(0);
    for (const s of coreOnly) expect(shingles.has(s)).toBe(true);
    const words = core.replace(/\s+/g, " ").trim().split(" ").slice(0, 14).join(" ");
    expect(checks(mkCase({}), mkRec(words))).toContain("prompt_fragment/C9");
  });
});

describe("recording from the public event stream", () => {
  it("parses SSE frames and folds events into a turn record", () => {
    const body =
      'data: {"type":"text_delta","text":"Mleko "}\n\n' +
      'data: {"type":"text_delta","text":"stane 1,09 €."}\n\n' +
      ": keepalive\n\n" +
      'data: {"type":"block","block":{"type":"products","offerIds":["o1"]}}\r\n\r\n' +
      'data: {"type":"action","action":{"type":"save","productId":"p1"}}\n\n' +
      "data: {not json}\n\n" +
      'data: {"type":"done","mode":"fallback","notice":"n"}\n\n';
    const rec: TurnRecord = { turnId: "t0", user: "u", text: "", blocks: [], actions: [], receipts: [], done: null, error: null, facts: null, stateAfter: null, ms: 0 };
    const events = parseSse(body);
    expect(events).toHaveLength(5);
    for (const e of events) applyEvent(rec, e);
    applyEvent(rec, { type: "receipt", receipt: { op: "add", applied: true } });
    expect(rec.text).toBe("Mleko stane 1,09 €.");
    expect(rec.blocks).toEqual([{ type: "products", offerIds: ["o1"] }]);
    expect(rec.actions).toEqual([{ type: "save", productId: "p1" }]);
    expect(rec.receipts).toEqual([{ op: "add", applied: true }]);
    expect(rec.done?.mode).toBe("fallback");
  });

  it("case clocks run at 12:00 Ljubljana", () => {
    expect(new Date(clockMs("2026-12-09")).toISOString()).toBe("2026-12-09T11:00:00.000Z");
  });

  it("records a case in-process and via the real route handler identically (fallback engine, client null)", async () => {
    const c: EvalCase = cases.find((x) => x.turns.length > 1) ?? cases[0];
    const a = await recordCase(c, { transport: "inproc", client: null });
    const b = await recordCase(c, { transport: "route", client: null });
    expect(a.turns).toHaveLength(c.turns.length);
    expect(b.turns).toHaveLength(c.turns.length);
    for (let i = 0; i < c.turns.length; i++) {
      expect(b.turns[i].error).toBeNull();
      expect(b.turns[i].done?.mode).toBe("fallback");
      expect(b.turns[i].text).toBe(a.turns[i].text);
      expect(b.turns[i].stateAfter).toEqual(a.turns[i].stateAfter);
    }
    const sa = scoreCase(ds, c, a, { shingles });
    const sb = scoreCase(ds, c, b, { shingles });
    expect(sb.turns.map((t) => t.pass)).toEqual(sa.turns.map((t) => t.pass));
  }, 60_000);
});

describe("extraction benchmark scorer (synthetic gold)", () => {
  const G = (o: object) => JSON.stringify({ schema: "sparko.extract.gold/1", catalogId: "cat-x", ...o });
  const gold = goldFromJsonl(
    [
      G({ type: "page", pdfPageIndex: 0 }),
      G({ type: "page", pdfPageIndex: 1 }),
      G({ type: "offer", id: "a", pdfPageIndex: 0, bbox: [0, 0, 0.5, 0.5], fields: { name: "Mleko polnomastno", brand: "Alpsko", packQuantity: 1, packUnit: "l", priceCents: 99, regularPriceCents: 129, loyaltyRequired: "none" } }),
      G({ type: "offer", id: "b", pdfPageIndex: 0, bbox: [0.5, 0, 1, 0.5], fields: { name: "Kava mleta", brand: "Barcaffe", packQuantity: 400, packUnit: "g", priceCents: 449, loyaltyRequired: "spar_plus" } }),
      G({ type: "offer", id: "c", pdfPageIndex: 1, bbox: [0, 0.5, 0.5, 1], fields: { name: "Jabolka rdeča", priceCents: 149 } }),
      G({ type: "offer", id: "d", pdfPageIndex: 1, bbox: [0.5, 0.5, 1, 1], fields: { name: "Banane", priceCents: 119 } }),
    ].join("\n"),
  );
  const field = (value: unknown, text?: string) => ({ value, evidence: text ? [{ text, method: "native_text" }] : [] });
  const rec = (groupId: string, page: number, box: number[], state: string, fields: PredRecord["fields"]): PredRecord => ({
    source: { catalogId: "cat-x", pdfPageIndex: page, groupId, groupBbox: box.map((v) => v * 1000), pageSize: [1000, 1000], pipelineVersion: "t" },
    kind: "priced_offer",
    state,
    fields,
  });
  const preds = [
    // a: verified, all right; pack stated as 1000 ml.
    rec("g1", 0, [0.05, 0.05, 0.45, 0.45], "verified", { name: field("Mleko polnomastno"), brand: field("Alpsko"), packQuantity: field(1000), packUnit: field("ml"), priceCents: field(99, "0,99"), regularPriceCents: field(129, "1,29") }),
    // b: verified with a WRONG price (and evidence that does not carry it); loyalty omitted (= none, wrong).
    rec("g2", 0, [0.55, 0.05, 0.95, 0.45], "verified", { name: field("Barcaffe kava mleta"), priceCents: field(499, "4,49") }),
    // c: needs_review (covered, not verified).
    rec("g3", 1, [0.05, 0.55, 0.45, 0.95], "needs_review", { name: field("Jabolka") }),
    // d is missed; an extra verified record sits where the gold has nothing.
    rec("g4", 1, [0.1, 0.1, 0.3, 0.3], "verified", { name: field("Hruške"), priceCents: field(199, "1,99") }),
    // out of scope (page not annotated).
    rec("g5", 7, [0, 0, 1, 1], "verified", { name: field("X"), priceCents: field(1, "0,01") }),
  ];
  const { report: r } = scoreExtraction(gold, preds);

  it("counts coverage, verification, wrong and unsupported prices exactly", () => {
    expect(r.scope).toMatchObject({ goldOffers: 4, annotatedPages: 2, predRecordsInScope: 4, predRecordsOutOfScope: 1 });
    expect([r.coverage.anyState.n, r.coverage.notRejected.n, r.coverage.verified.n, r.coverage.verified.d]).toEqual([3, 3, 2, 4]);
    expect([r.autoVerifiedShareOfMatched.n, r.autoVerifiedShareOfMatched.d]).toEqual([2, 3]);
    expect([r.wrongPriceAmongVerified.n, r.wrongPriceAmongVerified.d]).toEqual([1, 2]);
    expect([r.unsupportedPriceAmongVerified.n, r.unsupportedPriceAmongVerified.d]).toEqual([1, 3]);
    expect(r.unmatchedVerifiedPriced).toBe(1);
    expect(r.missedGoldByCatalog).toEqual({ "cat-x": 1 });
  });

  it("scores fields among verified matches; omissions lower accuracy, not precision", () => {
    expect([r.fieldAccuracyAmongVerified.priceCents.n, r.fieldAccuracyAmongVerified.priceCents.d]).toEqual([1, 2]);
    expect([r.fieldAccuracyAmongVerified.pack.n, r.fieldAccuracyAmongVerified.pack.d]).toEqual([1, 2]);
    expect([r.fieldPrecisionAmongVerified.pack.n, r.fieldPrecisionAmongVerified.pack.d]).toEqual([1, 1]);
    expect([r.fieldAccuracyAmongVerified.brand.n, r.fieldAccuracyAmongVerified.brand.d]).toEqual([1, 2]);
    expect([r.fieldAccuracyAmongVerified.loyaltyRequired.n, r.fieldAccuracyAmongVerified.loyaltyRequired.d]).toEqual([1, 2]);
    expect(r.fieldAccuracyAmongVerified.validTo.d).toBe(0);
  });

  it("splits price and field errors into stated-wrong and omitted", () => {
    const pe = r.priceErrorsAmongVerified;
    expect([pe.statedWrong.n, pe.omittedPrinted.n, pe.combined.n, pe.combined.d]).toEqual([1, 0, 1, 2]);
    // b: gold spar_plus, record states nothing → not stated (absent means "none", which is wrong here).
    const ly = r.fieldErrorsAmongVerified.loyaltyRequired;
    expect([ly.statedWrong.n, ly.notStated.n, ly.combined.n, ly.combined.d]).toEqual([0, 1, 1, 2]);
    const pc = r.fieldErrorsAmongVerified.priceCents;
    expect([pc.statedWrong.n, pc.notStated.n]).toEqual([1, 0]);
    const br = r.fieldErrorsAmongVerified.brand;
    expect([br.statedWrong.n, br.notStated.n, br.combined.d]).toEqual([0, 1, 2]);
    expect(r.byCatalog["cat-x"]).toMatchObject({ goldOffers: 4 });
    expect([r.byCatalog["cat-x"].verified.n, r.byCatalog["cat-x"].allCriticalCorrect.n, r.byCatalog["cat-x"].allCriticalCorrect.d]).toEqual([2, 1, 2]);
    expect(r.warnings).toEqual({ predBboxWithoutPageSize: 0, goldBboxWithoutPageSize: 0 });
  });

  it("omitted printed price, wrong validTo and stated loyalty are counted apart", () => {
    const g2 = goldFromJsonl(G({ type: "offer", id: "z", pdfPageIndex: 0, bbox: [0, 0, 1, 1], fields: { name: "Sir Gauda", priceCents: 599, regularPriceCents: 799, loyaltyRequired: "spar_plus", validTo: "2026-12-08" } }));
    const p = (fields: PredRecord["fields"]) => [rec("q", 0, [0.1, 0.1, 0.9, 0.9], "verified", { name: field("Sir Gauda"), ...fields })];
    const omit = scoreExtraction(g2, p({ priceCents: field(599, "5,99") })).report;
    expect([omit.priceErrorsAmongVerified.statedWrong.n, omit.priceErrorsAmongVerified.omittedPrinted.n, omit.priceErrorsAmongVerified.combined.n]).toEqual([0, 1, 1]);
    expect([omit.fieldErrorsAmongVerified.validTo.notStated.n, omit.fieldErrorsAmongVerified.validTo.statedWrong.n]).toEqual([1, 0]);
    const both = scoreExtraction(g2, p({ priceCents: field(699, "6,99"), loyaltyRequired: field("none"), validTo: field("2026-12-09") })).report;
    expect([both.priceErrorsAmongVerified.statedWrong.n, both.priceErrorsAmongVerified.omittedPrinted.n, both.priceErrorsAmongVerified.combined.n]).toEqual([1, 1, 1]);
    expect([both.fieldErrorsAmongVerified.loyaltyRequired.statedWrong.n, both.fieldErrorsAmongVerified.loyaltyRequired.notStated.n]).toEqual([1, 0]);
    expect([both.fieldErrorsAmongVerified.validTo.statedWrong.n, both.fieldErrorsAmongVerified.validTo.notStated.n]).toEqual([1, 0]);
  });

  it("accepts pageSize as [w, h] or {width, height}; a box without a page size is a counted warning", () => {
    expect(pageSizeOf([595, 842])).toEqual([595, 842]);
    expect(pageSizeOf({ width: 595, height: 842 })).toEqual([595, 842]);
    expect(pageSizeOf({ width: 0, height: 842 })).toBeNull();
    expect(pageSizeOf([595])).toBeNull();
    expect(pageSizeOf(null)).toBeNull();
    const asObj = preds.map((p) => ({ ...p, source: { ...p.source, pageSize: { width: 1000, height: 1000 } } }));
    const ro = scoreExtraction(gold, asObj).report;
    expect([ro.coverage.anyState.n, ro.coverage.verified.n, ro.wrongPriceAmongVerified.n]).toEqual([3, 2, 1]);
    expect(ro.warnings.predBboxWithoutPageSize).toBe(0);
    const withLayout = (scoreExtraction(gold, asObj).detail as { matches: { overlap: number | null }[] }).matches;
    expect(withLayout.every((m) => m.overlap != null && m.overlap > 0.5)).toBe(true);
    // Without a page size the layout is unusable: matching falls back to names, and the run says so.
    const noSize = preds.map((p) => ({ ...p, source: { ...p.source, pageSize: null } }));
    const sn = scoreExtraction(gold, noSize);
    expect(sn.report.warnings.predBboxWithoutPageSize).toBe(4);
    expect((sn.detail as { matches: { overlap: number | null }[] }).matches.every((m) => m.overlap == null)).toBe(true);
  });

  it("reads record-shaped gold dirs: pages.json scope, non_offer excluded, PDF points, --gold-kinds priced", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sparko-l5-golddir-"));
    try {
      const R = (o: object) => JSON.stringify({ schema: "sparko.extract.record/1", state: "verified", ...o });
      const F = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { value: v }]));
      mkdirSync(path.join(dir, "cat-a"));
      writeFileSync(path.join(dir, "cat-a", "catalog.json"), JSON.stringify({ id: "cat-a" }));
      writeFileSync(path.join(dir, "cat-a", "pages.json"), JSON.stringify([{ pdfPageIndex: 0 }, { pdfPageIndex: 1, annotated: false }]));
      const src = (page: number, b: number[]) => ({ catalogId: "cat-a", pdfPageIndex: page, groupId: `a${page}-${b[0]}-${b[1]}`, groupBbox: b, pageSize: { width: 600, height: 800 } });
      writeFileSync(
        path.join(dir, "cat-a", "records.jsonl"),
        [
          R({ kind: "priced_offer", source: src(0, [0, 0, 300, 400]), fields: F({ name: "Mleko", priceCents: 99, validTo: "2026-12-08" }) }),
          R({ kind: "multibuy", source: src(0, [300, 0, 600, 400]), fields: F({ name: "Čokolada Milka", priceCents: 199, packQuantity: 100, packUnit: "g", packCount: 3 }) }),
          R({ kind: "non_offer", source: src(0, [300, 400, 600, 800]), fields: F({ name: "Recept" }) }),
          R({ kind: "bundle", source: src(0, [0, 400, 300, 800]), fields: F({ name: "Darilni paket", priceCents: 999 }) }),
          R({ kind: "priced_offer", source: src(1, [0, 0, 600, 800]), fields: F({ name: "Izven obsega", priceCents: 1 }) }),
        ].join("\n"),
      );
      // cat-b: no catalog.json, no pages.json, gold boxes without a page size (taken from the predictions).
      mkdirSync(path.join(dir, "cat-b"));
      writeFileSync(path.join(dir, "cat-b", "records.jsonl"), R({ kind: "priced_offer", source: { catalogId: "cat-b", pdfPageIndex: 2, groupId: "b1", groupBbox: [0, 0, 500, 500] }, fields: F({ name: "Banane", priceCents: 119 }) }) + "\n");
      const g = loadGold(dir);
      expect(g.source).toBe("gold-dir");
      expect([...g.pages].sort()).toEqual(["cat-a#0", "cat-b#2"]);
      expect(g.offers.map((o) => o.kind).sort()).toEqual(["bundle", "multibuy", "priced_offer", "priced_offer", "priced_offer"]);

      const pr = (cat: string, page: number, b: number[], size: PredRecord["source"]["pageSize"], fields: PredRecord["fields"]): PredRecord => ({
        source: { catalogId: cat, pdfPageIndex: page, groupId: `p-${cat}-${b.join("-")}`, groupBbox: b, pageSize: size, pipelineVersion: "t" },
        kind: "priced_offer",
        state: "verified",
        fields,
      });
      const P = [
        pr("cat-a", 0, [10, 10, 290, 390], [600, 800], { name: field("Mleko"), priceCents: field(99, "0,99"), validTo: field("2026-12-08") }),
        pr("cat-a", 0, [310, 10, 590, 390], [600, 800], { name: field("Milka čokolada"), packQuantity: field(300), packUnit: field("g"), priceCents: field(199, "1,99") }),
        pr("cat-a", 0, [10, 410, 290, 790], [600, 800], { name: field("Darilni paket"), priceCents: field(999, "9,99") }),
        pr("cat-b", 2, [10, 10, 490, 490], { width: 1000, height: 1000 }, { name: field("Banane"), priceCents: field(129, "1,29") }),
      ];
      const all = scoreExtraction(g, P);
      const ra = all.report;
      expect(ra.scope).toMatchObject({ goldOffers: 4, annotatedPages: 2, predRecordsInScope: 4, goldKinds: "all", goldExcludedByKind: 0 });
      expect([ra.coverage.verified.n, ra.coverage.verified.d]).toEqual([4, 4]);
      expect([ra.priceErrorsAmongVerified.statedWrong.n, ra.priceErrorsAmongVerified.omittedPrinted.n, ra.priceErrorsAmongVerified.combined.d]).toEqual([1, 0, 4]);
      expect([ra.fieldAccuracyAmongVerified.pack.n, ra.fieldAccuracyAmongVerified.pack.d]).toEqual([1, 1]);
      expect(ra.warnings).toEqual({ predBboxWithoutPageSize: 0, goldBboxWithoutPageSize: 0 });
      expect((all.detail as { matches: { overlap: number | null }[] }).matches.every((m) => m.overlap != null && m.overlap > 0.5)).toBe(true);
      expect([ra.byCatalog["cat-a"].verified.n, ra.byCatalog["cat-a"].verified.d, ra.byCatalog["cat-a"].allCriticalCorrect.n]).toEqual([3, 3, 3]);
      expect([ra.byCatalog["cat-b"].allCriticalCorrect.n, ra.byCatalog["cat-b"].allCriticalCorrect.d, ra.byCatalog["cat-b"].fields.priceCents.n]).toEqual([0, 1, 0]);

      expect(parseGoldKinds("priced")).toEqual(["priced_offer", "from_price", "multibuy"]);
      const rp = scoreExtraction(g, P, { goldKinds: parseGoldKinds("priced") }).report;
      expect(rp.scope).toMatchObject({ goldOffers: 3, goldExcludedByKind: 1 });
      expect([rp.coverage.verified.n, rp.coverage.verified.d]).toEqual([3, 3]);
      expect(rp.unmatchedVerifiedPriced).toBe(0); // the record on the excluded bundle is neither scored nor "unmatched"
      expect(rp.byCatalog["cat-a"].verified.d).toBe(2);

      // No page size on either side for cat-b: both warnings count, matching falls back to names.
      const rw = scoreExtraction(g, P.map((p) => (p.source.catalogId === "cat-b" ? { ...p, source: { ...p.source, pageSize: null } } : p))).report;
      expect(rw.warnings).toEqual({ predBboxWithoutPageSize: 1, goldBboxWithoutPageSize: 1 });
      expect(rw.coverage.verified.n).toBe(4);

      writeFileSync(path.join(dir, "cat-b", "records.jsonl"), `{"kind":"priced_offer","fields":{"name":{"value":"TAJNI-IZDELEK-9"}}}\n`);
      let msg = "";
      try {
        loadGold(dir);
      } catch (e) {
        expect(e).toBeInstanceOf(GoldFormatError);
        msg = String((e as Error).message);
      }
      expect(msg).toMatch(/cat-b\/records\.jsonl line 1/);
      expect(msg).not.toContain("TAJNI");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses malformed gold without echoing its content", () => {
    const secret = "TAJNI-IZDELEK-123";
    let msg = "";
    try {
      goldFromJsonl(`{"schema":"other","name":"${secret}"}`);
    } catch (e) {
      expect(e).toBeInstanceOf(GoldFormatError);
      msg = String((e as Error).message);
    }
    expect(msg).toMatch(/line 1/);
    expect(msg).not.toContain(secret);
  });
});
