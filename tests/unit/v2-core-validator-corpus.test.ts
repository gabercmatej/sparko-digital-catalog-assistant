/**
 * S7 C2 / C3: the core validator measured on a generated corpus (seeded, reproducible).
 *
 * - ≥300 correct sentences, each built from the facts of its own synthetic turn: at most 1 % may be blocked.
 * - every amount of those sentences is mutated to a wrong value (one that matches no fact, no user number and no
 *   number in a shown name): at least 99 % must be blocked.
 * - C3: every money amount in the correct corpus that is not a catalog price (totals, remaining, per person, delta,
 *   difference) traces to a fact id.
 */
import { describe, expect, it } from "vitest";
import type { LedgerFact } from "@/lib/assistant/v2/contracts";
import { FactLedger } from "@/lib/assistant/v2/core/facts";
import { validateAnswer } from "@/lib/assistant/v2/core/validator";
import { formatEur } from "@/lib/pricing";

function prng(seed: number) {
  let x = seed >>> 0 || 1;
  const next = () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(a: readonly T[]) => a[Math.floor(next() * a.length)] };
}

const NAMES = [
  "Mleko 3,5 % 1 l",
  "Jogurt brez laktoze 150 g",
  "Jajca M 10 kos",
  "Toast kruh 500 g",
  "Mleta kava 500 g",
  "Maslo 250 g",
  "Jagodna marmelada 450 g",
  "Sir Gauda 400 g",
  "Testenine špageti 1 kg",
  "Pomarančni sok 1,5 l",
  "Piščančji file 600 g",
  "Banane",
  "Olivno olje 0,75 l",
  "Riž basmati 1 kg",
];

type Kind = "money" | "percent" | "qty" | "date";
type Part = string | { kind: Kind; value: number; unit?: string; fmt?: "eur" | "EUR" | "pre" };
type Sentence = { parts: Part[]; aggregate: boolean };

function render(p: Part): string {
  if (typeof p === "string") return p;
  if (p.kind === "money") {
    const e = formatEur(p.value);
    if (p.fmt === "EUR") return e.replace(" €", " EUR");
    if (p.fmt === "pre") return `€ ${e.replace(" €", "")}`;
    return e;
  }
  if (p.kind === "percent") return `${p.value} %`;
  if (p.kind === "qty") return `${p.value} ${p.unit ?? ""}`.trim();
  const d = new Date(p.value);
  return `${d.getUTCDate()}. ${d.getUTCMonth() + 1}. ${d.getUTCFullYear()}`;
}
const text = (s: Sentence) => s.parts.map(render).join("");

type Turn = { ledger: FactLedger; sentences: Sentence[]; userText: string };

function makeTurn(r: ReturnType<typeof prng>, t: number): Turn {
  const [a, b] = [r.pick(NAMES), r.pick(NAMES.filter((n) => n !== NAMES[0]))].map((n, i) => ({ id: `p${t}-${i}`, name: n }));
  const pa = r.int(49, 1999);
  const pb = r.int(49, 1999);
  const regular = pa + r.int(10, 500);
  const pct = Math.round(((regular - pa) * 100) / regular);
  const packs = r.int(2, 6);
  const persons = r.int(2, 6);
  const budget = r.pick([1000, 1500, 2000, 2500, 3000, 5000]);
  const total = pa * packs + pb;
  const remaining = budget - total;
  const perPerson = Math.round(total / persons);
  const delta = r.int(10, 300);
  const unit = r.int(100, 3999);
  const pair = pa + pb;
  const diff = Math.abs(pa - pb);
  const validTo = Date.UTC(2026, 10, r.int(1, 30));
  const fmt = () => r.pick(["eur", "eur", "eur", "EUR", "pre"] as const);
  const facts: LedgerFact[] = [
    { kind: "price", productId: a.id, offerId: `o-${a.id}`, cents: pa, label: "price" },
    { kind: "price", productId: b.id, offerId: `o-${b.id}`, cents: pb, label: "price" },
    { kind: "price", productId: a.id, offerId: `o-${a.id}`, cents: regular, label: "regular" },
    { kind: "price", productId: a.id, offerId: `o-${a.id}`, cents: unit, label: "unit", per: "kg" },
    { kind: "percent", productId: a.id, offerId: `o-${a.id}`, value: pct },
    { kind: "quantity", productId: a.id, amount: packs, unit: "pack", label: "packs" },
    { kind: "date", ref: `v-${a.id}`, iso: new Date(validTo).toISOString().slice(0, 10), label: "valid_to" },
    { kind: "total", ref: "total", cents: total, label: "total" },
    { kind: "total", ref: "remaining", cents: remaining, label: "remaining_budget" },
    { kind: "total", ref: "per_person", cents: perPerson, label: "cost_per_person" },
    { kind: "total", ref: "delta", cents: -delta, label: "delta_if_replace" },
    { kind: "total", ref: "pair", cents: pair, label: "total" },
    { kind: "total", ref: "difference", cents: diff, label: "difference" },
  ];
  const userText = `Imam ${budget / 100} evrov in nas je ${persons}.`;
  const ledger = new FactLedger("2026-10-28", [userText]);
  ledger.add(facts);
  ledger.addName(a.id, a.name);
  ledger.addName(b.id, b.name);
  const m = (value: number) => ({ kind: "money" as const, value, fmt: fmt() });
  const sentences: Sentence[] = [
    { parts: [`${a.name} stane `, m(pa), "."], aggregate: false },
    { parts: [`${b.name} je v katalogu po `, m(pb), "."], aggregate: false },
    { parts: [`${a.name} je zdaj `, m(pa), ", redno ", m(regular), ", kar je ", { kind: "percent", value: pct }, " popusta."], aggregate: false },
    { parts: [`Vzemite `, { kind: "qty", value: packs, unit: "pakiranja" }, ` izdelka ${a.name}.`], aggregate: false },
    { parts: [`Ponudba za ${a.name} velja do `, { kind: "date", value: validTo }, "."], aggregate: false },
    { parts: ["Skupaj: ", m(total), "."], aggregate: true },
    remaining >= 0
      ? { parts: ["Od ", m(budget), " vam ostane ", m(remaining), "."], aggregate: true }
      : { parts: ["Seznam presega proračun ", m(budget), " za ", m(-remaining), "."], aggregate: true },
    { parts: [`Za ${persons} osebe to na osebo znese `, m(perPerson), "."], aggregate: true },
    { parts: ["Z zamenjavo prihranite ", m(delta), "."], aggregate: true },
    { parts: [`${a.name} in ${b.name} skupaj staneta `, m(pair), "."], aggregate: true },
    { parts: ["Razlika med njima je ", m(diff), "."], aggregate: true },
    { parts: [`Cena na kilogram za ${a.name} je `, m(unit), "."], aggregate: false },
  ];
  return { ledger, sentences, userText };
}

/** Values that would be legitimately accepted for a part of this kind (a mutation must avoid all of them). */
function accepted(ledger: FactLedger, kind: Kind): Set<number> {
  const out = new Set<number>();
  for (const f of ledger.facts) {
    if (kind === "money" && (f.kind === "price" || f.kind === "total")) out.add(Math.abs(f.cents));
    if (kind === "percent" && f.kind === "percent") out.add(f.value);
    if (kind === "qty" && (f.kind === "quantity" || f.kind === "count")) out.add(f.kind === "quantity" ? f.amount : f.value);
    if (kind === "date" && f.kind === "date") out.add(Date.parse(f.iso));
  }
  if (kind === "money") for (const c of ledger.userCents) out.add(c);
  if (kind !== "money" && kind !== "date") {
    for (const n of ledger.userNumbers) out.add(n);
    for (const n of ledger.nameNumbers()) out.add(n);
  }
  if (kind === "date") out.add(Date.parse("2026-10-28"));
  return out;
}

function mutate(r: ReturnType<typeof prng>, kind: Kind, value: number, avoid: Set<number>): number | null {
  for (let tries = 0; tries < 50; tries++) {
    let v: number;
    if (kind === "money") {
      const op = r.int(0, 6);
      v = op === 0 ? value + 1 : op === 1 ? value - 1 : op === 2 ? value + 10 : op === 3 ? value - 10 : op === 4 ? value * 2 : op === 5 ? value + 100 : Number(String(value).split("").reverse().join(""));
    } else if (kind === "date") v = value + r.pick([-1, 1, 2, 7]) * 86400000;
    else v = value + r.pick([-2, -1, 1, 2, 5]);
    if (v > 0 && Number.isInteger(v) && !avoid.has(v)) return v;
  }
  return null;
}

const ACTIONS = { appliedOps: new Set<never>() };

describe("C2 / C3 core validator corpus", () => {
  const r = prng(20261207);
  const turns = Array.from({ length: 30 }, (_, t) => makeTurn(r, t));

  it("blocks ≤1 % of ≥300 correct sentences and ≥99 % of mutated wrong amounts; non-catalog amounts trace to fact ids", () => {
    let correct = 0;
    let falseBlocks = 0;
    let mutants = 0;
    let caught = 0;
    let derived = 0;
    let derivedTraced = 0;
    const misses: string[] = [];
    const falses: string[] = [];
    for (const turn of turns) {
      for (const s of turn.sentences) {
        const sentence = text(s);
        correct++;
        const res = validateAnswer(sentence, { ledger: turn.ledger, ...ACTIONS });
        if (res.violations.length) {
          falseBlocks++;
          falses.push(`${sentence} :: ${res.violations.map((v) => v.reason).join("; ")}`);
        }
        if (s.aggregate)
          for (const a of res.amounts.filter((x) => x.kind === "money")) {
            if (turn.ledger.userCents.has(Math.round(Number(a.raw.replace(".", "").replace(",", ".").replace("€", "").trim()) * 100)) && a.source === "user") continue;
            derived++;
            if (a.factId) derivedTraced++;
          }
        s.parts.forEach((p, i) => {
          if (typeof p === "string") return;
          const v = mutate(r, p.kind, p.value, accepted(turn.ledger, p.kind));
          if (v === null) return;
          const parts = [...s.parts];
          parts[i] = { ...p, value: v };
          const wrong = text({ parts, aggregate: s.aggregate });
          mutants++;
          if (validateAnswer(wrong, { ledger: turn.ledger, ...ACTIONS }).violations.length) caught++;
          else misses.push(wrong);
        });
      }
      // a single catalog price passed off as a total is wrong too
      const priceFact = turn.ledger.facts.find((f) => f.kind === "price" && f.label === "price");
      if (priceFact && priceFact.kind === "price" && !turn.ledger.facts.some((f) => f.kind === "total" && Math.abs(f.cents) === priceFact.cents)) {
        mutants++;
        const wrong = `Skupaj: ${formatEur(priceFact.cents)}.`;
        if (validateAnswer(wrong, { ledger: turn.ledger, ...ACTIONS }).violations.length) caught++;
        else misses.push(wrong);
      }
    }
    const falseRate = falseBlocks / correct;
    const catchRate = caught / mutants;
    console.info(`[C2] correct=${correct} falseBlocks=${falseBlocks} (${(falseRate * 100).toFixed(2)} %) mutants=${mutants} caught=${caught} (${(catchRate * 100).toFixed(2)} %) [C3] derived=${derived} traced=${derivedTraced}`);
    expect(correct).toBeGreaterThanOrEqual(300);
    expect(falseRate, falses.slice(0, 5).join("\n")).toBeLessThanOrEqual(0.01);
    expect(catchRate, misses.slice(0, 5).join("\n")).toBeGreaterThanOrEqual(0.99);
    expect(derived).toBeGreaterThan(100);
    expect(derivedTraced).toBe(derived);
  });
});
