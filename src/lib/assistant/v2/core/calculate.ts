/**
 * S7 core pipeline: `calculate`, the only source of derived amounts. Everything is integer cents, and every result
 * is a named LedgerFact. The validator accepts an amount in the answer only when it equals a fact of this turn, so
 * the model never adds, subtracts or divides money on its own.
 *
 * Card rules:
 * - spPlus true → card prices only;
 * - spPlus false → prices without the card;
 * - spPlus null → both sides, named `…:with_card` / `…:without_card`.
 *
 * Without the card, an offer that requires SPAR plus is charged at its verified regular price. A line with no
 * verified regular price is unpriced (never guessed). Upcoming offers are never priced: pickOffer returns only
 * current offers, or archived ones that are flagged as such.
 */
import { z } from "zod";
import type { LedgerFact, ToolContext, ToolDefinition, ToolResult } from "../contracts";
import type { CatalogRepository, OfferView } from "@/lib/catalog/repository";
import { formatEur, linePrice, productContent, unitPrice } from "@/lib/pricing";
import { err, perPerson, pickOffer } from "../tools/common";
import { s } from "../tools/schema";
import type { CoreStateHandle } from "./listOps";

export const CALC_KINDS = [
  "total",
  "remaining_budget",
  "cost_per_person",
  "delta_if_replace",
  "pairwise_difference",
  "packs_needed",
  "cost_of_used_portion",
  "unit_price",
] as const;
export type CalcKind = (typeof CALC_KINDS)[number];
export type Side = "with_card" | "without_card";

const itemZod = z.strictObject({ product_id: z.string().trim().min(1).max(300), packs: z.int().min(0).max(99) });
export const calcZod = z.strictObject({
  kind: z.enum(CALC_KINDS),
  items: z.array(itemZod).max(40),
  budget_cents: z.int().min(0).max(100_000_000),
  persons: z.int().min(0).max(100),
  needed_amount: z.int().min(0).max(1_000_000),
  needed_unit: z.enum(["g", "ml", "kos", "none"]),
});
export type CalcInput = z.output<typeof calcZod>;

const inputSchema = s.object({
  kind: s.enumOf(
    CALC_KINDS,
    "total = price of the items (or the list); remaining_budget = budget minus total; cost_per_person = total / persons; delta_if_replace = list total change when items[0] (a list line) is replaced by items[1]; pairwise_difference = items[0] vs items[1]; packs_needed = packs of items[0] for needed_amount; cost_of_used_portion = cost of needed_amount of items[0]; unit_price = price per kg/l of each item.",
  ),
  items: s.array(s.object({ product_id: s.string("Catalog product id from a tool result."), packs: s.int("Packs (1-99); 0 = 1 or the list's packs.") }), "Products. Empty array = the to_buy lines of the user's list (with their packs)."),
  budget_cents: s.int("Budget in cents; 0 = the session budget."),
  persons: s.int("Number of persons; 0 = the session's servings."),
  needed_amount: s.int("Amount needed (packs_needed / cost_of_used_portion), in needed_unit; 0 = none."),
  needed_unit: s.enumOf(["g", "ml", "kos", "none"], "Unit of needed_amount."),
});

export function sidesFor(spPlus: boolean | null): Side[] {
  return spPlus === true ? ["with_card"] : spPlus === false ? ["without_card"] : ["with_card", "without_card"];
}

/** Pack price of one offer on one side: null when the side has no verified price. */
function sideOffer(v: OfferView, side: Side): { priceCents: number; regularPriceCents: number | null; priceUnit: OfferView["offer"]["priceUnit"] } | null {
  const o = v.offer;
  if (side === "with_card" || !o.conditions.spPlusRequired) return { priceCents: o.priceCents, regularPriceCents: o.regularPriceCents, priceUnit: o.priceUnit };
  if (o.regularPriceCents === null) return null;
  return { priceCents: o.regularPriceCents, regularPriceCents: o.regularPriceCents, priceUnit: o.priceUnit };
}

export type CalcLine = { product_id: string; name: string; packs: number; offer_id: string | null; archived: boolean; card_required: boolean; line: Partial<Record<Side, number | null>> };
export type CalcData = {
  kind: CalcKind;
  sides: Side[];
  lines: CalcLine[];
  results: { name: string; side: Side | null; cents?: number; eur?: string; amount?: number; unit?: string }[];
  unpriced: { product_id: string; reason: string }[];
  note?: string;
};

type Priced = { lines: CalcLine[]; views: Map<string, OfferView>; unpriced: { product_id: string; reason: string }[] };

async function priceItems(repo: CatalogRepository, items: { product_id: string; packs: number }[], asOf: string, sides: Side[]): Promise<Priced> {
  const lines: CalcLine[] = [];
  const views = new Map<string, OfferView>();
  const unpriced: Priced["unpriced"] = [];
  for (const it of items) {
    const v = await pickOffer(repo, it.product_id, asOf, false);
    const product = v?.product ?? (await repo.getProduct(it.product_id));
    const line: CalcLine = { product_id: it.product_id, name: product?.name ?? it.product_id, packs: it.packs, offer_id: v?.offer.id ?? null, archived: v?.status === "expired", card_required: !!v?.offer.conditions.spPlusRequired, line: {} };
    if (!v) {
      unpriced.push({ product_id: it.product_id, reason: product ? "no_offer_today" : "unknown_product" });
      for (const sd of sides) line.line[sd] = null;
      lines.push(line);
      continue;
    }
    views.set(it.product_id, v);
    for (const sd of sides) {
      const so = sideOffer(v, sd);
      const lp = so ? linePrice(so, v.product, it.packs) : null;
      line.line[sd] = lp && lp.priced ? lp.lineCents : null;
      if (line.line[sd] === null) unpriced.push({ product_id: it.product_id, reason: so ? "weight_priced_unknown_weight" : `${sd}_price_unknown` });
    }
    lines.push(line);
  }
  return { lines, views, unpriced };
}

function sumSide(lines: CalcLine[], side: Side): number | null {
  let t = 0;
  for (const l of lines) {
    const c = l.line[side];
    if (c === null || c === undefined) return null;
    t += c;
  }
  return t;
}

/** Pure calculation on priced lines (exported for property tests). */
export function halfUp(numerator: number, denominator: number): number {
  return Math.floor((numerator * 2 + denominator) / (2 * denominator));
}

export function createCalculateTool(handle: CoreStateHandle, repo: CatalogRepository): ToolDefinition<CalcInput, CalcData> {
  return {
    name: "calculate",
    description:
      "Every derived amount (totals, remaining budget, per person, differences, packs needed, cost of a used portion, unit price) comes from this tool, in integer cents with the SPAR plus card rule applied. Quote its `eur` values exactly; never add or subtract amounts yourself.",
    inputSchema,
    parse: (raw) => {
      const r = calcZod.safeParse(raw);
      return r.success ? { ok: true, value: r.data } : { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    },
    run: async (input, ctx: ToolContext): Promise<ToolResult<CalcData>> => {
      const parsed = calcZod.safeParse(input);
      if (!parsed.success) return err(ctx, "invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
      return runCalculate(parsed.data, ctx, handle, repo);
    },
  };
}

export async function runCalculate(input: CalcInput, ctx: ToolContext, handle: CoreStateHandle, repo: CatalogRepository): Promise<ToolResult<CalcData>> {
  const state = handle.get();
  const sides = sidesFor(ctx.spPlus);
  const listItems = (state.basket?.lines ?? []).filter((l) => l.status === "to_buy").map((l) => ({ product_id: l.productId, packs: l.packs }));
  const items = input.items.length ? input.items.map((i) => ({ product_id: i.product_id, packs: i.packs > 0 ? i.packs : 1 })) : listItems;
  const facts: LedgerFact[] = [];
  const results: CalcData["results"] = [];
  const total = (ref: string, cents: number, label: Extract<LedgerFact, { kind: "total" }>["label"], side: Side | null) => {
    facts.push({ kind: "total", ref, cents, label });
    results.push({ name: ref, side, cents, eur: formatEur(cents) });
  };
  const qty = (productId: string, amount: number, unit: string, label: "needed" | "packs" | "leftover") => {
    facts.push({ kind: "quantity", productId, amount, unit, label });
    results.push({ name: label, side: null, amount, unit });
  };
  const sideRef = (name: string, sd: Side) => (sides.length > 1 ? `${name}:${sd}` : name);
  const sideLabel = (sd: Side) => (sd === "with_card" ? ("total_with_card" as const) : ("total_without_card" as const));
  const done = async (p: Priced, note?: string): Promise<ToolResult<CalcData>> => {
    for (const l of p.lines) {
      const v = p.views.get(l.product_id);
      for (const sd of sides) {
        const c = l.line[sd];
        if (c === null || c === undefined || !v) continue;
        facts.push({ kind: "total", ref: `line:${l.product_id}${sides.length > 1 ? `:${sd}` : ""}`, cents: c, label: "line" });
        if (l.packs > 1) facts.push({ kind: "price", productId: l.product_id, offerId: v.offer.id, cents: c / l.packs, label: sd === "without_card" && v.offer.conditions.spPlusRequired ? "regular" : "price" });
      }
    }
    const offerIds = [...p.views.values()].map((v) => v.offer.id);
    const productIds = p.lines.map((l) => l.product_id);
    return {
      ok: true,
      asOf: ctx.asOf,
      source: "calculate",
      data: { kind: input.kind, sides, lines: p.lines, results, unpriced: p.unpriced, ...(note ? { note } : {}) },
      facts,
      productIds,
      offerIds,
    };
  };

  if (!items.length) return err(ctx, "invalid_input", "No items and the list is empty.", { kind: input.kind });

  switch (input.kind) {
    case "total":
    case "remaining_budget":
    case "cost_per_person": {
      const p = await priceItems(repo, items, ctx.asOf, sides);
      const budget = input.budget_cents || state.constraints.budgetCents || state.basket?.budgetCents || 0;
      const persons = input.persons || state.constraints.servings || 0;
      if (input.kind === "remaining_budget" && !budget) return err(ctx, "invalid_input", "No budget: ask the user for it.");
      if (input.kind === "cost_per_person" && !persons) return err(ctx, "invalid_input", "No number of persons: ask the user.");
      if (input.kind === "remaining_budget") {
        facts.push({ kind: "total", ref: "budget", cents: budget, label: "budget" });
        results.push({ name: "budget", side: null, cents: budget, eur: formatEur(budget) });
      }
      for (const sd of sides) {
        const t = sumSide(p.lines, sd);
        if (t === null) continue;
        total(sideRef("total", sd), t, sideLabel(sd), sd);
        if (input.kind === "remaining_budget") total(sideRef("remaining", sd), budget - t, "remaining_budget", sd);
        if (input.kind === "cost_per_person") {
          const pp = perPerson(t, persons);
          if (pp) total(sideRef("per_person", sd), pp.cents, "cost_per_person", sd);
        }
      }
      if (input.kind === "cost_per_person") facts.push({ kind: "count", ref: "persons", value: persons });
      return done(p);
    }
    case "delta_if_replace": {
      if (items.length < 2) return err(ctx, "invalid_input", "items[0] = the list line, items[1] = the replacement.");
      const [oldItem, newItem] = items;
      const line = (state.basket?.lines ?? []).find((l) => l.productId === oldItem.product_id && l.status === "to_buy");
      const packs = line?.packs ?? oldItem.packs;
      const before = listItems.length && line ? listItems : [{ product_id: oldItem.product_id, packs }];
      const after = before.map((i) => (i.product_id === oldItem.product_id ? { product_id: newItem.product_id, packs } : i));
      const pb = await priceItems(repo, before, ctx.asOf, sides);
      const pa = await priceItems(repo, after.filter((i) => i.product_id === newItem.product_id), ctx.asOf, sides);
      const merged: Priced = { lines: [...pb.lines, ...pa.lines], views: new Map([...pb.views, ...pa.views]), unpriced: [...pb.unpriced, ...pa.unpriced] };
      for (const sd of sides) {
        const tb = sumSide(pb.lines, sd);
        const oldLine = pb.lines.find((l) => l.product_id === oldItem.product_id)?.line[sd];
        const newLine = pa.lines[0]?.line[sd];
        if (tb === null || oldLine === null || oldLine === undefined || newLine === null || newLine === undefined) continue;
        const ta = tb - oldLine + newLine;
        total(sideRef("total_before", sd), tb, sideLabel(sd), sd);
        total(sideRef("total_after", sd), ta, sideLabel(sd), sd);
        total(sideRef("delta", sd), ta - tb, "delta_if_replace", sd);
      }
      return done(merged);
    }
    case "pairwise_difference": {
      if (items.length < 2) return err(ctx, "invalid_input", "Two items are needed.");
      const p = await priceItems(repo, items.slice(0, 2), ctx.asOf, sides);
      for (const sd of sides) {
        const a = p.lines[0].line[sd];
        const b = p.lines[1].line[sd];
        if (a === null || a === undefined || b === null || b === undefined) continue;
        total(sideRef("difference", sd), Math.abs(a - b), "pairwise_difference", sd);
        results.push({ name: sideRef("cheaper", sd), side: sd, unit: a === b ? "equal" : a < b ? p.lines[0].product_id : p.lines[1].product_id });
      }
      return done(p);
    }
    case "packs_needed":
    case "cost_of_used_portion": {
      const it = items[0];
      const v = await pickOffer(repo, it.product_id, ctx.asOf, false);
      if (!v) return err(ctx, "not_found", "No priced offer for this product today.");
      if (!input.needed_amount || input.needed_unit === "none") return err(ctx, "invalid_input", "needed_amount and needed_unit are required.");
      const content = productContent(v.product);
      const dimOk = content && ((content.dim === "mass" && input.needed_unit === "g") || (content.dim === "volume" && input.needed_unit === "ml"));
      const per = dimOk ? content!.amount : input.needed_unit === "kos" && v.product.quantity?.unit === "kos" ? v.product.quantity.amount : 0;
      if (!per) return err(ctx, "invalid_input", "The pack content is unknown in this unit.");
      if (input.kind === "packs_needed") {
        const packs = Math.ceil(input.needed_amount / per);
        qty(it.product_id, input.needed_amount, input.needed_unit, "needed");
        qty(it.product_id, packs, "pack", "packs");
        qty(it.product_id, packs * per - input.needed_amount, input.needed_unit, "leftover");
        const p = await priceItems(repo, [{ product_id: it.product_id, packs }], ctx.asOf, sides);
        for (const sd of sides) {
          const c = p.lines[0].line[sd];
          if (c !== null && c !== undefined) total(sideRef("total", sd), c, sideLabel(sd), sd);
        }
        return done(p);
      }
      const p = await priceItems(repo, [{ product_id: it.product_id, packs: 1 }], ctx.asOf, sides);
      qty(it.product_id, input.needed_amount, input.needed_unit, "needed");
      for (const sd of sides) {
        const c = p.lines[0].line[sd];
        if (c === null || c === undefined) continue;
        total(sideRef("used_portion", sd), halfUp(c * input.needed_amount, per), "cost_of_used_portion", sd);
      }
      return done(p, "The whole pack must still be bought; this is the cost of the used part only.");
    }
    case "unit_price": {
      const p = await priceItems(repo, items, ctx.asOf, sides);
      for (const l of p.lines) {
        const v = p.views.get(l.product_id);
        if (!v) continue;
        for (const sd of sides) {
          const so = sideOffer(v, sd);
          const u = so ? unitPrice({ priceCents: so.priceCents, priceUnit: so.priceUnit, unitPrice: so.priceCents === v.offer.priceCents ? v.offer.unitPrice : null }, v.product) : null;
          if (!u) continue;
          facts.push({ kind: "price", productId: l.product_id, offerId: v.offer.id, cents: u.cents, label: "unit", per: u.per });
          results.push({ name: sideRef(`unit:${l.product_id}`, sd), side: sd, cents: u.cents, eur: `${formatEur(u.cents)}/${u.per}` });
        }
      }
      return done(p);
    }
  }
}
