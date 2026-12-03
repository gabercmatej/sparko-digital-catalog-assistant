import { describe, expect, it } from "vitest";
import { aggregate, answerSource, parseEngineLogLine, scoreTurn } from "../../evals/score";
import { diagFromDone } from "../../evals/run";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});
const kase = (id: string, n = 1): EvalCase => ({
  id, tags: ["search"], now: "2026-10-30T10:00:00+01:00", spPlus: "unset",
  turns: Array.from({ length: n }, () => ({ user: "x", check: { rubric: "r" } })),
});

describe("scorer v1.6 empty answers", () => {
  it("fails an empty answer even when no other check applies", () => {
    const s = scoreTurn(kase("e"), { caseId: "e", now: "", turns: [tr({ text: "   " })] }, 0);
    expect(s.pass).toBe(false);
    expect(s.failures).toContain("empty answer");
  });
  it("passes a non-empty answer with no checks", () => {
    const s = scoreTurn(kase("e"), { caseId: "e", now: "", turns: [tr({ text: "Živjo!" })] }, 0);
    expect(s.pass).toBe(true);
  });
});

describe("parseEngineLogLine", () => {
  it("parses a live line with repair and violations", () => {
    const p = parseEngineLogLine("[chat-v2] turn=eval-kava-25-t0 mode=live model=claude-haiku-5-5 in=100 out=1004 cacheR=0 cacheW=0 iter=3 tools=2 ms=900 cost=$0.0010 violations=1 [datum] stops=tool_use,end_turn,repair:max_tokens repaired");
    expect(p?.turnId).toBe("eval-kava-25-t0");
    expect(p?.diag).toMatchObject({ source: "log", stopReasons: ["tool_use", "end_turn", "repair:max_tokens"], repaired: true, violations: 1 });
    expect(p?.diag.fallbackReason).toBeUndefined();
  });
  it("parses a fallback reason", () => {
    const p = parseEngineLogLine("[chat-v2] turn=t-1 mode=fallback/rejected model=m in=1 out=1 cacheR=0 cacheW=0 iter=1 tools=0 ms=5 cost=$0 violations=2 [a, b] stops=end_turn");
    expect(p?.diag).toMatchObject({ fallbackReason: "rejected", repaired: false, violations: 2, stopReasons: ["end_turn"] });
  });
  it("reads the chat-intel format repaired=ok / repaired=violation", () => {
    const ok = parseEngineLogLine("[chat-v2] turn=t-2 mode=live model=m in=1 out=1 cacheR=0 cacheW=0 iter=1 tools=1 ms=5 cost=$0 violations=1 [6,99 € (cena ne pripada izdelku)] stops=repair:end_turn repaired=ok");
    expect(ok?.diag.repaired).toBe(true);
    const bad = parseEngineLogLine("[chat-v2] turn=t-3 mode=fallback/rejected model=m in=1 out=7 cacheR=0 cacheW=0 iter=1 tools=1 ms=5 cost=$0 violations=2 [x | repair x] stops=repair:aborted repaired=violation");
    expect(bad?.diag).toMatchObject({ repaired: false, fallbackReason: "rejected", stopReasons: ["repair:aborted"] });
  });
  it("answerSource counts repaired=ok from the stored raw line (older stored diag said false)", () => {
    const raw = "[chat-v2] turn=t-2 mode=live model=m stops=repair:end_turn repaired=ok";
    const r: CaseRun = { caseId: "a", now: "x", turns: [tr({ text: "ok", diag: { source: "log", stopReasons: ["repair:end_turn"], repaired: false, violations: 1, raw } })] };
    expect(answerSource([kase("a")], [r], []).repaired).toBe(1);
  });
  it("ignores other lines", () => {
    expect(parseEngineLogLine("something else")).toBeNull();
  });
});

describe("diagFromDone", () => {
  it("reads a structured trace", () => {
    const d = diagFromDone({ type: "done", mode: "fallback", fallbackReason: "timeout", trace: { stopReasons: ["max_tokens"], repaired: false, violations: ["x"] } });
    expect(d).toEqual({ source: "trace", stopReasons: ["max_tokens"], repaired: false, fallbackReason: "timeout", violations: 1 });
  });
  it("returns undefined without a trace", () => {
    expect(diagFromDone({ type: "done", mode: "live" })).toBeUndefined();
  });
});

describe("answerSource metrics", () => {
  it("counts live, fallback, empty and passes that are fallbacks", () => {
    const cases = [kase("a", 3)];
    const runs: CaseRun[] = [{
      caseId: "a", now: "", turns: [
        tr({ text: "ok", diag: { source: "log", stopReasons: ["end_turn"], repaired: false, violations: 0 } }),
        tr({ text: "fallback odgovor", mode: "fallback", diag: { source: "log", stopReasons: ["end_turn"], repaired: true, fallbackReason: "rejected", violations: 1 } }),
        tr({ text: "", diag: { source: "log", stopReasons: ["tool_use", "repair:max_tokens"], repaired: true, violations: 1 } }),
      ],
    }];
    const scores = cases[0].turns.map((_, i) => scoreTurn(cases[0], runs[0], i));
    const a = answerSource(cases, runs, scores);
    expect(a).toMatchObject({ live: 1, fallback: 1, empty: 1, fallbackPasses: 1, repaired: 2, withDiag: 3 });
    expect(a.fallbackReasons).toEqual({ rejected: 1 });
    expect(a.stopReasonCounts).toEqual({ end_turn: 2, tool_use: 1 });
    expect(aggregate(cases, runs, scores).answerSource).toEqual(a);
  });
});
