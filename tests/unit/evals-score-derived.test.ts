import { describe, expect, it } from "vitest";
import { getProduct, offers } from "../../src/lib/catalog";
import { derivedCents, scoreTurn } from "../../evals/score";
import type { CaseRun, EvalCase, TurnResult } from "../../evals/lib/types";

const tr = (over: Partial<TurnResult>): TurnResult => ({
  user: "x", text: "", blocks: [], productIds: [], offerIds: [], recipeIds: [], toolCalls: [],
  mode: "live", latencyMs: 1, usage: null, costUsd: 0, ...over,
});

// a product with exactly one offer and a gram pack size, so the expected numbers are unambiguous
const pick = (() => {
  const byProduct = new Map<string, typeof offers>();
  for (const o of offers) byProduct.set(o.productId, [...(byProduct.get(o.productId) ?? []), o]);
  for (const [pid, os] of byProduct) {
    const ps = (getProduct(pid) as { packSize?: string } | undefined)?.packSize ?? "";
    const m = ps.match(/^(\d+)\s*g$/i);
    if (os.length === 1 && m) return { pid, offer: os[0], grams: Number(m[1]) };
  }
  throw new Error("no suitable product in catalog");
})();

describe("scorer v1.1 derivedCents", () => {
  const run = (user: string): CaseRun => ({ caseId: "d", now: "2026-11-30T10:00:00+01:00", turns: [tr({ user, productIds: [pick.pid] })] });

  it("accepts k × price only for quantities the user typed", () => {
    const d = derivedCents(run("koliko stanejo 4 takšni?"), 0, ["koliko stanejo 4 takšni?"]);
    expect(d.has(pick.offer.priceCents * 4)).toBe(true);
    expect(d.has(pick.offer.priceCents * 7)).toBe(false);
  });

  it("accepts number words as quantities", () => {
    const d = derivedCents(run("vzamem tri"), 0, ["vzamem tri"]);
    expect(d.has(pick.offer.priceCents * 3)).toBe(true);
  });

  it("does not treat money, percents or pack sizes as quantities", () => {
    const u = "do 10 € in 3,5 % in 1 l";
    const d = derivedCents(run(u), 0, [u]);
    expect(d.has(pick.offer.priceCents * 10)).toBe(false);
  });

  it("accepts the per-kg unit price", () => {
    const d = derivedCents(run("cena na kg?"), 0, ["cena na kg?"]);
    expect(d.has(Math.round(pick.offer.priceCents / (pick.grams / 1000)))).toBe(true);
  });

  it("rejects an arbitrary unrelated amount", () => {
    const d = derivedCents(run("koliko je skupaj 2"), 0, ["koliko je skupaj 2"]);
    expect(d.has(123457)).toBe(false);
  });
});

describe("scorer v1.2 derivedCents", () => {
  const byProduct = new Map<string, typeof offers>();
  for (const o of offers) byProduct.set(o.productId, [...(byProduct.get(o.productId) ?? []), o]);
  const find = (re: RegExp) => {
    for (const [pid, os] of byProduct) {
      const ps = (getProduct(pid) as { packSize?: string } | undefined)?.packSize ?? "";
      if (os.length === 1 && re.test(ps)) return { pid, offer: os[0], packSize: ps };
    }
    return null;
  };
  const run = (pid: string, user: string): CaseRun => ({ caseId: "d", now: "2026-11-30T10:00:00+01:00", turns: [tr({ user, productIds: [pid] })] });

  const kilo = find(/^1\s*kg$/i);
  it.skipIf(!kilo)("treats '2 kg' of a 1 kg pack as 2 packs", () => {
    const u = "koliko bi stalo 2 kg?";
    expect(derivedCents(run(kilo!.pid, u), 0, [u]).has(kilo!.offer.priceCents * 2)).toBe(true);
    expect(derivedCents(run(kilo!.pid, "kaj je to?"), 0, ["kaj je to?"]).has(kilo!.offer.priceCents * 2)).toBe(false);
  });

  const multi = find(/^\d+\s*[x×]\s*\d+(?:[.,]\d+)?\s*l$/i);
  it.skipIf(!multi)("uses the full multipack volume for the unit price", () => {
    const m = multi!.packSize.match(/^(\d+)\s*[x×]\s*(\d+(?:[.,]\d+)?)/i)!;
    const litres = Number(m[1]) * Number(m[2].replace(",", "."));
    const d = derivedCents(run(multi!.pid, "cena na liter?"), 0, ["cena na liter?"]);
    expect(d.has(Math.round(multi!.offer.priceCents / litres))).toBe(true);
  });
});

describe("scorer v1.3 contextProductIds", () => {
  const p = pick;
  const price = (p.offer.priceCents / 100).toFixed(2).replace(".", ",");
  const kase: EvalCase = {
    id: "ctx", tags: ["search"], now: "2026-11-30T10:00:00+01:00", spPlus: "no",
    turns: [{ user: "koliko stane?", check: { expectedProductIds: { anyOf: [p.pid] }, rubric: "x" } }],
  };

  it("verifies a price of a context-only product", () => {
    const run: CaseRun = { caseId: "ctx", now: kase.now, turns: [tr({ text: `Cena je ${price} €.`, contextProductIds: [p.pid] })] };
    expect(scoreTurn(kase, run, 0).unverifiedNumbers).toEqual([]);
    const without: CaseRun = { caseId: "ctx", now: kase.now, turns: [tr({ text: `Cena je ${price} €.` })] };
    expect(scoreTurn(kase, without, 0).unverifiedNumbers.length).toBeGreaterThan(0);
  });

  it("does not count context ids as shown products", () => {
    const run: CaseRun = { caseId: "ctx", now: kase.now, turns: [tr({ text: "Tukaj je.", contextProductIds: [p.pid] })] };
    expect(scoreTurn(kase, run, 0).failures.some((f) => f.startsWith("none of the expected products shown"))).toBe(true);
  });
});
