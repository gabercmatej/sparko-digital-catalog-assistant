/**
 * Lead 5 (S7) eval instrument v2: offline self-tests. No network, no paid API (client is always null), 0 USD.
 * The engine runs on the deterministic fallback; Date is faked by tests/current/setup.ts, case clocks are explicit.
 */
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_OPEN_PATH, buildDevOpen, serialise } from "../../evals/v2/build-dev-open";
import { loadDataset, REPO_ROOT } from "../../evals/v2/dataset";
import { GoldFormatError, goldFromJsonl, scoreExtraction, type PredRecord } from "../../evals/v2/extraction";
import { fakeTranscript } from "../../evals/v2/fake-engine";
import { DEFAULT_JUDGE_MODEL, judgeTurn, summariseJudge, type JudgeClient } from "../../evals/v2/judge";
import { isInsideRepo, loadCases, writeOutsideRepo } from "../../evals/v2/io";
import { runMutationSuite } from "../../evals/v2/mutations";
import { openPaidGate, parseBudget, PaidRefused } from "../../evals/v2/paid";
import { isConsumed, labelText, provenance } from "../../evals/v2/provenance";
import { applyEvent, clockMs, parseSse, recordCase } from "../../evals/v2/record";
import { headline, promptShingles, scoreCase, systemPromptText } from "../../evals/v2/scorer";
import { CASE_SCHEMA, type EvalCase, type TurnRecord } from "../../evals/v2/types";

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
    const changed = execFileSync("git", ["diff", "--name-only", base, "--", "evals", ":!evals/v2", ":!evals/browser/v2"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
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
  }, 120_000);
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
