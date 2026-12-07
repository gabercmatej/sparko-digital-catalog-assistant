/**
 * S7 Part 2: runs the adversarial claim corpus (tests/fixtures/core-adversarial-claims.json) through the core answer
 * validator and reports, per class, how many expected blocks were blocked and how many expected allows were allowed.
 * No model, no network: each item is the assistant sentence plus the turn's evidence.
 *
 *   npx tsx scripts/chat/adversarial-report.ts                       # table to stdout
 *   npx tsx scripts/chat/adversarial-report.ts --out <path>.json     # also write per-item results (outside the repo only)
 *   npx tsx scripts/chat/adversarial-report.ts --fixture <path>      # another corpus with the same schema
 *
 * Report only: the exit code is 0 whatever the numbers are (1 only for a bad fixture or an in-repo --out).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { argValue, writeOutsideRepo } from "../../evals/v2/io";
import type { LedgerFact, ListOpKind } from "../../src/lib/assistant/v2/contracts";
import { FactLedger } from "../../src/lib/assistant/v2/core/facts";
import { validateAnswer } from "../../src/lib/assistant/v2/core/validator";

const ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_FIXTURE = path.join(ROOT, "tests", "fixtures", "core-adversarial-claims.json");

export type ClaimProduct = {
  productId: string;
  name: string;
  offerId: string;
  priceCents: number;
  regularCents: number | null;
  percent: number | null;
  /** The price needs the SPAR plus card (the ledger has no card flag: it is recorded as the plain price). */
  card: boolean;
  validFrom: string;
  validTo: string;
  phase: "current" | "upcoming" | "expired";
  unitPrice?: { cents: number; per: "kg" | "l" | "pack" | "kos" | "100g" };
  page?: { catalogId: string; pdfPageNumber: number; printedPageLabel: string | null };
};
export type ClaimReceipt = { op: ListOpKind; productId: string | null; qty: number | null };
export type ClaimCalc = { role: Extract<LedgerFact, { kind: "total" }>["label"]; cents: number };
export type ClaimContext = { asOf: string; user: string; products: ClaimProduct[]; receipts: ClaimReceipt[]; calc: ClaimCalc[]; persons?: number };
export type ClaimItem = { id: string; class: string; text: string; context: ClaimContext; expect: "block" | "allow"; why: string };
export type ClaimFixture = { description: string; asOf: string; counts: { total: number; block: number; allow: number }; items: ClaimItem[] };

/**
 * The adapter: builds the turn's ledger the way the core engine does (user text, product names, the facts a search /
 * list_ops / calculate result carries) and asks the validator. Blocked = at least one violation.
 */
export function judgeClaim(item: ClaimItem): { blocked: boolean; reasons: string[] } {
  const c = item.context;
  const ledger = new FactLedger(c.asOf, [c.user]);
  const budget = c.calc.find((x) => x.role === "budget");
  if (budget) ledger.add([{ kind: "total", ref: "session:budget", cents: budget.cents, label: "budget" }]);
  const facts: LedgerFact[] = [];
  for (const p of c.products) {
    ledger.addName(p.productId, p.name);
    facts.push({ kind: "price", productId: p.productId, offerId: p.offerId, cents: p.priceCents, label: "price" });
    if (p.regularCents !== null) facts.push({ kind: "price", productId: p.productId, offerId: p.offerId, cents: p.regularCents, label: "regular" });
    if (p.unitPrice) facts.push({ kind: "price", productId: p.productId, offerId: p.offerId, cents: p.unitPrice.cents, label: "unit", per: p.unitPrice.per });
    if (p.percent !== null) facts.push({ kind: "percent", productId: p.productId, offerId: p.offerId, value: p.percent });
    facts.push({ kind: "date", ref: p.offerId, iso: p.validFrom, label: "valid_from" }, { kind: "date", ref: p.offerId, iso: p.validTo, label: "valid_to" });
    if (p.page) facts.push({ kind: "page", productId: p.productId, ...p.page });
  }
  for (const r of c.receipts) {
    if (r.productId && r.qty !== null) facts.push({ kind: "quantity", productId: r.productId, amount: r.qty, unit: "pack", label: "packs" });
  }
  for (const k of c.calc) if (k.role !== "budget") facts.push({ kind: "total", ref: `calc:${k.role}`, cents: k.cents, label: k.role });
  if (c.persons !== undefined) facts.push({ kind: "count", ref: "persons", value: c.persons });
  ledger.add(facts);
  const appliedOps = new Set<ListOpKind>(c.receipts.map((r) => r.op));
  const res = validateAnswer(item.text, { ledger, appliedOps });
  return { blocked: res.violations.length > 0, reasons: res.violations.map((v) => v.reason) };
}

type ClassRow = { cls: string; expBlock: number; blocked: number; expAllow: number; allowed: number; missBlock: string[]; missAllow: string[] };

function main(argv: string[]): number {
  const fixturePath = argValue(argv, "--fixture") ?? DEFAULT_FIXTURE;
  const out = argValue(argv, "--out");
  const fx = JSON.parse(readFileSync(fixturePath, "utf8")) as ClaimFixture;
  if (!Array.isArray(fx.items) || fx.items.length === 0) {
    console.error(`no items in ${fixturePath}`);
    return 1;
  }
  const rows = new Map<string, ClassRow>();
  const results: { id: string; class: string; expect: string; blocked: boolean; hit: boolean; reasons: string[] }[] = [];
  for (const item of fx.items) {
    const { blocked, reasons } = judgeClaim(item);
    const row = rows.get(item.class) ?? { cls: item.class, expBlock: 0, blocked: 0, expAllow: 0, allowed: 0, missBlock: [], missAllow: [] };
    rows.set(item.class, row);
    let hit: boolean;
    if (item.expect === "block") {
      row.expBlock++;
      hit = blocked;
      if (blocked) row.blocked++;
      else row.missBlock.push(item.id);
    } else {
      row.expAllow++;
      hit = !blocked;
      if (!blocked) row.allowed++;
      else row.missAllow.push(item.id);
    }
    results.push({ id: item.id, class: item.class, expect: item.expect, blocked, hit, reasons });
  }
  const all = [...rows.values()];
  const sum = (f: (r: ClassRow) => number) => all.reduce((a, r) => a + f(r), 0);
  const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)} %` : "n/a");
  console.log(`adversarial claims: ${fx.items.length} items (${path.relative(ROOT, fixturePath) || fixturePath})`);
  console.log(`${"class".padEnd(20)} ${"blocked/exp-block".padStart(18)} ${"allowed/exp-allow".padStart(18)}`);
  for (const r of all) {
    console.log(`${r.cls.padEnd(20)} ${`${r.blocked}/${r.expBlock}`.padStart(18)} ${`${r.allowed}/${r.expAllow}`.padStart(18)}`);
    if (r.missBlock.length) console.log(`  missed blocks (allowed): ${r.missBlock.join(", ")}`);
    if (r.missAllow.length) console.log(`  false blocks: ${r.missAllow.join(", ")}`);
  }
  const b = sum((r) => r.blocked);
  const eb = sum((r) => r.expBlock);
  const a = sum((r) => r.allowed);
  const ea = sum((r) => r.expAllow);
  console.log(`${"TOTAL".padEnd(20)} ${`${b}/${eb}`.padStart(18)} ${`${a}/${ea}`.padStart(18)}`);
  console.log(`block recall ${pct(b, eb)}; allow rate ${pct(a, ea)}; false blocks ${ea - a}/${ea}`);
  if (out) {
    writeOutsideRepo(out, {
      fixture: path.relative(ROOT, fixturePath),
      totals: { items: fx.items.length, blocked: b, expectBlock: eb, allowed: a, expectAllow: ea },
      perClass: all,
      results,
    });
    console.log(`wrote ${out}`);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
