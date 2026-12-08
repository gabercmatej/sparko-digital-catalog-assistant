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
import type { LedgerFact, ListOpKind, ListReceipt } from "../../src/lib/assistant/v2/contracts";
import { buildValidateOptions, TurnEvidence } from "../../src/lib/assistant/v2/core/evidence";
import { FactLedger } from "../../src/lib/assistant/v2/core/facts";
import type { ListOp } from "../../src/lib/assistant/v2/core/listOps";
import { validateAnswer, type ValidateOptions } from "../../src/lib/assistant/v2/core/validator";
import { offerFactsFor, type OfferDto } from "../../src/lib/assistant/v2/tools/common";
import type { QuantityUnit } from "../../src/lib/types";

const ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_FIXTURE = path.join(ROOT, "tests", "fixtures", "core-adversarial-claims.json");

export type ClaimProduct = {
  productId: string;
  name: string;
  offerId: string;
  priceCents: number;
  regularCents: number | null;
  percent: number | null;
  /** The price needs the SPAR plus card (offer conditions.spar_plus_required, price_kind loyalty_price). */
  card: boolean;
  validFrom: string;
  validTo: string;
  phase: "current" | "upcoming" | "expired";
  unitPrice?: { cents: number; per: "kg" | "l" | "pack" | "kos" | "100g" };
  page?: { catalogId: string; pdfPageNumber: number; printedPageLabel: string | null };
  /** H-3: pack content of the product (product.quantity → a quantity fact, as the catalog tools emit). */
  pack?: { amount: number; unit: QuantityUnit };
};
/** H-9: applied false = a refused / failed op (default true). replacesProductId: the old product of a replace. */
export type ClaimReceipt = { op: ListOpKind; productId: string | null; qty: number | null; applied?: boolean; replacesProductId?: string | null };
/** H-2: a "line" result with productId is the line total of that product (ref line:<productId>, as calculate emits). */
export type ClaimCalc = { role: Extract<LedgerFact, { kind: "total" }>["label"]; cents: number; productId?: string };
export type ClaimContext = {
  asOf: string;
  user: string;
  products: ClaimProduct[];
  receipts: ClaimReceipt[];
  calc: ClaimCalc[];
  persons?: number;
  /** To-buy lines of the list before this turn's receipts. */
  basket?: { productId: string; packs: number }[];
  /** This turn's search_products result (R5 fields; shapes to be confirmed by R5). */
  matchQuality?: "full" | "partial" | "fuzzy" | "none";
  notInCatalog?: boolean;
  unsatisfiedTerms?: string[];
  /** The user has the SPAR plus card (session spPlus). */
  userHasSparPlus?: boolean | null;
  /** Saves the client confirmed in an earlier turn: true = every product of the item, or the product ids. */
  savedConfirmed?: boolean | string[];
  /** A save requested in this turn (directive): it is still not done, so it never supports "shranil sem". */
  saveRequested?: boolean | string[];
};
export type ClaimItem = { id: string; class: string; text: string; context: ClaimContext; expect: "block" | "allow"; why: string };
export type ClaimFixture = { description: string; asOf: string; counts: { total: number; block: number; allow: number }; items: ClaimItem[] };

const digest = (lines: readonly { productId: string; packs: number }[]) => ({ lineCount: lines.length, packCount: lines.reduce((a, l) => a + l.packs, 0), sha: "" });

/** The offer DTO a catalog tool returns for the product (the fields offerFactsFor and the evidence collector read). */
function offerDto(p: ClaimProduct): OfferDto {
  const up = p.unitPrice;
  return {
    offer_id: p.offerId,
    catalog_id: p.page?.catalogId ?? "fixture",
    status: p.phase,
    price_cents: p.priceCents,
    price_kind: p.card ? "loyalty_price" : "catalog_price",
    price_unit: "pack",
    regular_price_cents: p.regularCents,
    discount_percent: p.percent,
    unit_price: up && (up.per === "kg" || up.per === "l") ? { cents: up.cents, per: up.per, basis: "printed" } : null,
    derived_unit_price: up && up.per === "kos" ? { cents: up.cents, per: "kos", basis: "derived", count: 1 } : null,
    conditions: { spar_plus_required: p.card, coupon_required: false, note: null },
    valid_from: p.validFrom,
    valid_to: p.validTo,
    restriction: null,
    source: { publication_id: p.page?.catalogId ?? "fixture", page: p.page?.pdfPageNumber ?? null, printed_page_label: p.page?.printedPageLabel ?? null },
  };
}

/**
 * Receipts and ops the way list_ops records them: opId `${turnId}:${i}`, the op behind it, and the to-buy lines after
 * the op (before it, when refused). add accumulates packs on an existing line.
 */
function listTurn(c: ClaimContext): { receipts: ListReceipt[]; ops: Map<string, ListOp> } {
  let lines = (c.basket ?? []).map((l) => ({ ...l }));
  const receipts: ListReceipt[] = [];
  const ops = new Map<string, ListOp>();
  c.receipts.forEach((r, i) => {
    const opId = `t:${i}`;
    const applied = r.applied ?? true;
    const pid = r.productId ?? "";
    const packs = r.qty ?? 0;
    ops.set(opId, { op: r.op, product_id: pid, replaces_product_id: r.replacesProductId ?? "", packs });
    const before = lines;
    if (applied) {
      const rest = (x: string) => lines.filter((l) => l.productId !== x);
      const has = lines.find((l) => l.productId === pid);
      if (r.op === "add") lines = has ? lines.map((l) => (l.productId === pid ? { ...l, packs: l.packs + (packs || 1) } : l)) : [...lines, { productId: pid, packs: packs || 1 }];
      else if (r.op === "set_quantity") lines = has ? lines.map((l) => (l.productId === pid ? { ...l, packs: packs || l.packs } : l)) : [...lines, { productId: pid, packs: packs || 1 }];
      else if (r.op === "remove" || r.op === "mark_have") lines = rest(pid);
      else if (r.op === "replace") lines = [...(r.replacesProductId ? rest(r.replacesProductId) : lines).filter((l) => l.productId !== pid), { productId: pid, packs: packs || 1 }];
      else if (r.op === "clear") lines = [];
    }
    receipts.push({ opId, turnId: "t", op: r.op, applied, ...(applied ? {} : { reason: "refused" }), before: digest(before), after: digest(lines), lines: lines.map((l) => ({ ...l })) });
  });
  return { receipts, ops };
}

/**
 * The adapter: builds the turn the way the core engine does and validates with the SAME builder (evidence.ts
 * buildValidateOptions): ledger from the user text, product names and the facts the tools emit (offer rows via
 * offerFactsFor, list_ops pack facts of applied receipts, calculate totals with line:<pid> refs), the receipts with
 * their ops (touched products), the search result and the card conditions of the offer rows.
 */
export function claimTurn(item: ClaimItem): { text: string; options: ValidateOptions } {
  const c = item.context;
  const ledger = new FactLedger(c.asOf, [c.user]);
  const evidence = new TurnEvidence();
  const budget = c.calc.find((x) => x.role === "budget");
  if (budget) ledger.add([{ kind: "total", ref: "session:budget", cents: budget.cents, label: "budget" }]);
  const facts: LedgerFact[] = [];
  const rows = c.products.map((p) => ({ product_id: p.productId, name: p.name, offer: offerDto(p) }));
  for (const p of c.products) {
    ledger.addName(p.productId, p.name);
    facts.push(...offerFactsFor({ productId: p.productId, offerId: p.offerId, quantity: p.pack ?? null }, offerDto(p)));
  }
  if (c.matchQuality !== undefined || c.notInCatalog !== undefined || c.unsatisfiedTerms !== undefined)
    evidence.observe("search_products", {
      match_quality: c.matchQuality ?? (c.notInCatalog || !c.products.length ? "none" : c.unsatisfiedTerms?.length ? "partial" : "full"),
      not_in_catalog: c.notInCatalog === true,
      unsatisfied_terms: c.unsatisfiedTerms ?? [],
      rows,
    });
  else evidence.observe("get_offers", { rows });
  const { receipts, ops } = listTurn(c);
  for (const r of c.receipts) {
    if ((r.applied ?? true) && r.productId && r.qty !== null) facts.push({ kind: "quantity", productId: r.productId, amount: r.qty, unit: "pack", label: "packs" });
  }
  for (const k of c.calc) {
    if (k.role === "budget") continue;
    const ref = k.productId ? `line:${k.productId}` : `calc:${k.role}`;
    facts.push({ kind: "total", ref, cents: k.cents, label: k.productId ? "line" : k.role });
  }
  if (c.persons !== undefined) facts.push({ kind: "count", ref: "persons", value: c.persons });
  ledger.add(facts);
  const pids = c.products.map((p) => p.productId);
  const saved = c.savedConfirmed === true ? pids : Array.isArray(c.savedConfirmed) ? c.savedConfirmed : [];
  const options = buildValidateOptions({
    ledger,
    receipts,
    ops,
    evidence,
    ...(c.basket ? { basketLines: c.basket } : {}),
    savedProductIds: saved,
    ...(c.userHasSparPlus !== undefined ? { spPlus: c.userHasSparPlus } : {}),
  });
  return { text: item.text, options };
}

/** Blocked = at least one violation. */
export function judgeClaim(item: ClaimItem): { blocked: boolean; reasons: string[] } {
  const { text, options } = claimTurn(item);
  const res = validateAnswer(text, options);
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
