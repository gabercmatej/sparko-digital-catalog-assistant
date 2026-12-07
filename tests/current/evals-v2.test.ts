/**
 * Lead 5 (S7) eval instrument v2: offline self-tests. No network, no paid API (client is always null), 0 USD.
 * The engine runs on the deterministic fallback; Date is faked by tests/current/setup.ts, case clocks are explicit.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEV_OPEN_PATH, buildDevOpen, serialise } from "../../evals/v2/build-dev-open";
import { loadDataset, REPO_ROOT } from "../../evals/v2/dataset";
import { fakeTranscript } from "../../evals/v2/fake-engine";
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
