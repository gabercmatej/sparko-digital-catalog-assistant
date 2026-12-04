import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository, OfferView } from "@/lib/catalog/repository";
import { basketTotals, linePrice, type PricedLine } from "@/lib/pricing";
import type { Product } from "@/lib/types";
import { archiveMark, defineTool, err, ok, pickOffer, upcomingHint } from "./common";
import { resolveIngredient, type IngredientHit } from "./ingredients";
import { s } from "./schema";

const zod = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        product_id: z.string().trim().min(1).max(200),
        packs: z.int().min(1).max(99),
      }),
    )
    .min(1)
    .max(30),
  /** 0 / null / missing = no budget. */
  budget_cents: z.int().min(0).max(10_000_000).nullish().transform((v) => (v ? v : null)),
  /** 0 / null / missing = no per-serving split. */
  servings: z.int().min(0).max(100).nullish().transform((v) => (v ? v : null)),
});

const inputSchema = s.object({
  lines: s.array(
    s.object({
      product_id: s.string("Catalog product id from a previous tool result, or a plain ingredient name (e.g. mleto meso) to resolve to a current product."),
      packs: s.int("Number of packs, 1-99."),
    }),
    "1-30 basket lines. Repeated product ids are summed.",
  ),
  budget_cents: s.int("User budget in euro cents (e.g. 2000 = 20,00 EUR); 0 = no budget."),
  servings: s.int("Number of servings / people to split the total across, 1-100; 0 = no split."),
});

export type BasketLine = {
  product_id: string;
  name: string;
  offer_id: string;
  catalog_id: string;
  packs: number;
  unit_cents: number;
  line_cents: number;
  /** Null when the offer has no verified regular price. */
  regular_line_cents: number | null;
  basis: "printed" | "computed";
  valid_to: string;
  /** Archive mode: the offer is from the latest expired catalogs (a past price; never say it is valid now). */
  archived?: true;
  /** Present when the line was given as a free-text ingredient (not a product id): the text it was resolved from. */
  resolved_from?: string;
  /** "exact" = the product is named by the ingredient words; "derived" = by a derived form ("rižev" for "riž"). */
  match?: IngredientHit;
  /** Other current products that are also this ingredient (max 5), for an explicit swap. No prices: price them first. */
  other_matches?: { product_id: string; name: string }[];
};
/** An ingredient that could not be resolved to a current product. Never substituted: say it is missing. */
export type MissingIngredient = { query: string; packs: number; reason: "no_match" | "no_current_offer" };
/** A cheaper current product that is the same ingredient, offered only when the basket is over budget. */
export type CheaperSwap = { query: string; from_product_id: string; product_id: string; name: string; offer_id: string; line_cents: number; saves_cents: number; archived?: true };
export type UnpricedBasketLine = { product_id: string; packs: number; reason: "not_found" | "no_current_offer" | "weight_priced_unknown_weight" };
export type BasketRequirement =
  | { kind: "spar_plus"; offer_id: string; product_id: string; spar_plus_missing: boolean }
  | { kind: "coupon"; offer_id: string; product_id: string }
  | { kind: "condition"; offer_id: string; product_id: string; note: string }
  | { kind: "restriction"; offer_id: string; product_id: string; note: string };

export type BasketBudget = {
  budget_cents: number;
  /** total_cents <= budget_cents (unpriced lines are NOT included; see unpriced). */
  within: boolean;
  /** !within. */
  over_budget: boolean;
  /** max(0, total - budget). */
  over_by_cents: number;
  /** max(0, budget - total). */
  remaining_cents: number;
};
export type BasketServings = {
  servings: number;
  /** total_cents / servings rounded half up to whole cents (stated, so the model never rounds itself). */
  per_serving_cents: number;
  rounding: "half_up_to_cent";
};

export type BasketData = {
  lines: BasketLine[];
  total_cents: number;
  /** Null when any priced line lacks a regular price. */
  regular_total_cents: number | null;
  savings_cents: number | null;
  unpriced: UnpricedBasketLine[];
  requires: BasketRequirement[];
  /** Earliest valid_to of the priced lines: the basket price holds through this date. */
  valid_through: string;
  /** Null when no budget was given. */
  budget: BasketBudget | null;
  /** Null when no servings were given. */
  servings: BasketServings | null;
  /** True when some lines could not be priced: totals then cover only the priced lines. */
  partial: boolean;
  /** Free-text ingredients with no current product that IS the ingredient (also listed in unpriced). */
  missing: MissingIngredient[];
  /** Only when over budget: cheaper same-ingredient products for resolved lines, biggest saving first. */
  cheaper_swaps: CheaperSwap[];
};

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  // Merge repeated product ids (keeps first-occurrence order).
  const merged = new Map<string, number>();
  for (const l of input.lines) merged.set(l.product_id, (merged.get(l.product_id) ?? 0) + l.packs);

  const lines: BasketLine[] = [];
  const priced: PricedLine[] = [];
  const views: OfferView[] = [];
  const unpriced: UnpricedBasketLine[] = [];
  const requires: BasketRequirement[] = [];
  const facts: LedgerFact[] = [];
  const missing: MissingIngredient[] = [];
  const alternatives = new Map<BasketLine, Product[]>();

  for (const [productId, packs] of merged) {
    let product = await repo.getProduct(productId);
    let resolved: { from: string; match: IngredientHit; others: Product[] } | null = null;
    if (!product) {
      // Not a catalog id: treat it as a free-text ingredient ("mleto meso") and resolve it to a product that IS it.
      const r = await resolveIngredient(productId, ctx, repo);
      if (!r.ok) {
        missing.push({ query: productId, packs, reason: r.reason });
        unpriced.push({ product_id: productId, packs, reason: r.reason === "no_current_offer" ? "no_current_offer" : "not_found" });
        continue;
      }
      product = r.product;
      resolved = { from: productId, match: r.match, others: r.others };
    }
    const v = await pickOffer(repo, product.id, ctx.asOf, false);
    if (!v) {
      unpriced.push({ product_id: productId, packs, reason: "no_current_offer" });
      continue;
    }
    const lp = linePrice(v.offer, v.product, packs);
    if (!lp.priced) {
      unpriced.push({ product_id: productId, packs, reason: lp.reason === "invalid_packs" ? "no_current_offer" : lp.reason });
      continue;
    }
    priced.push(lp);
    views.push(v);
    const line: BasketLine = {
      product_id: product.id,
      name: product.name,
      offer_id: v.offer.id,
      catalog_id: v.catalog.id,
      packs,
      unit_cents: lp.unitCents,
      line_cents: lp.lineCents,
      regular_line_cents: lp.regularLineCents,
      basis: lp.basis,
      valid_to: v.window.to,
      ...archiveMark(v),
    };
    if (resolved) {
      line.resolved_from = resolved.from;
      line.match = resolved.match;
      line.other_matches = resolved.others.map((o) => ({ product_id: o.id, name: o.name }));
      alternatives.set(line, resolved.others);
    }
    lines.push(line);
    facts.push({ kind: "price", productId: product.id, offerId: v.offer.id, cents: lp.unitCents, label: "price", per: "pack" });
    facts.push({ kind: "quantity", productId: product.id, amount: packs, unit: "pack" });
    facts.push({ kind: "total", ref: product.id, cents: lp.lineCents, label: "line" });
    facts.push({ kind: "date", ref: v.offer.id, iso: v.window.to, label: "valid_to" });
    const c = v.offer.conditions;
    const ids = { offer_id: v.offer.id, product_id: product.id };
    if (c.spPlusRequired) requires.push({ kind: "spar_plus", ...ids, spar_plus_missing: !ctx.spPlus });
    if (c.couponRequired) requires.push({ kind: "coupon", ...ids });
    if (c.note) requires.push({ kind: "condition", ...ids, note: c.note });
    if (v.offer.availability.restricted) requires.push({ kind: "restriction", ...ids, note: v.offer.availability.note ?? v.catalog.availability ?? "restricted" });
  }

  if (lines.length === 0) {
    return err(ctx, "unavailable", `None of the basket lines can be priced on ${ctx.asOf}.`, { ...(await upcomingHint(repo, ctx.asOf)), unpriced, missing });
  }
  const totals = basketTotals(priced);
  const validThrough = lines.map((l) => l.valid_to).sort()[0];
  facts.push({ kind: "total", ref: "basket", cents: totals.totalCents, label: "total" });
  if (totals.regularTotalCents !== null) facts.push({ kind: "total", ref: "basket", cents: totals.regularTotalCents, label: "regular_total" });
  if (totals.savingsCents !== null) facts.push({ kind: "total", ref: "basket", cents: totals.savingsCents, label: "savings" });
  facts.push({ kind: "date", ref: "basket", iso: validThrough, label: "valid_to" });
  facts.push({ kind: "count", ref: "basket_unpriced", value: unpriced.length });

  let budget: BasketBudget | null = null;
  if (input.budget_cents !== null) {
    const b = input.budget_cents;
    const within = totals.totalCents <= b;
    budget = { budget_cents: b, within, over_budget: !within, over_by_cents: Math.max(0, totals.totalCents - b), remaining_cents: Math.max(0, b - totals.totalCents) };
    facts.push({ kind: "total", ref: "basket", cents: b, label: "budget" });
    facts.push({ kind: "total", ref: "basket_budget", cents: budget.within ? budget.remaining_cents : budget.over_by_cents, label: "difference" });
  }
  const swaps: CheaperSwap[] = [];
  const swapViews: OfferView[] = [];
  if (budget?.over_budget) {
    for (const [line, others] of alternatives) {
      let best: { swap: CheaperSwap; view: OfferView; unitCents: number } | null = null;
      for (const o of others) {
        const v = await pickOffer(repo, o.id, ctx.asOf, false);
        if (!v) continue;
        const lp = linePrice(v.offer, v.product, line.packs);
        if (!lp.priced || lp.lineCents >= line.line_cents) continue;
        if (best && lp.lineCents >= best.swap.line_cents) continue;
        best = {
          swap: { query: line.resolved_from!, from_product_id: line.product_id, product_id: o.id, name: o.name, offer_id: v.offer.id, line_cents: lp.lineCents, saves_cents: line.line_cents - lp.lineCents, ...archiveMark(v) },
          view: v,
          unitCents: lp.unitCents,
        };
      }
      if (!best) continue;
      swaps.push(best.swap);
      swapViews.push(best.view);
      facts.push({ kind: "price", productId: best.swap.product_id, offerId: best.swap.offer_id, cents: best.unitCents, label: "price", per: "pack" });
      facts.push({ kind: "total", ref: best.swap.product_id, cents: best.swap.line_cents, label: "line" });
      facts.push({ kind: "total", ref: best.swap.product_id, cents: best.swap.saves_cents, label: "savings" });
    }
    swaps.sort((a, b) => b.saves_cents - a.saves_cents);
  }
  let servings: BasketServings | null = null;
  if (input.servings !== null) {
    servings = { servings: input.servings, per_serving_cents: Math.floor((totals.totalCents * 2 + input.servings) / (2 * input.servings)), rounding: "half_up_to_cent" };
    facts.push({ kind: "count", ref: "basket_servings", value: input.servings });
    facts.push({ kind: "total", ref: "basket_per_serving", cents: servings.per_serving_cents, label: "total" });
  }

  const data: BasketData = {
    lines,
    total_cents: totals.totalCents,
    regular_total_cents: totals.regularTotalCents,
    savings_cents: totals.savingsCents,
    unpriced,
    requires,
    valid_through: validThrough,
    budget,
    servings,
    partial: unpriced.length > 0,
    missing,
    cheaper_swaps: swaps,
  };
  return ok(
    ctx,
    [...views, ...swapViews].map((v) => v.catalog.id),
    data,
    facts,
    [...lines.map((l) => l.product_id), ...swaps.map((s) => s.product_id)],
    [...lines.map((l) => l.offer_id), ...swaps.map((s) => s.offer_id)],
  );
}

export const priceBasketSpec = {
  name: "price_basket" as const,
  description:
    "Price a basket of 1-30 lines {product_id, packs 1-99} with the offers valid today. Returns per-line unit/line/regular cents, total_cents, regular_total_cents and savings_cents (null when any regular price is unknown), unpriced lines with reasons, requires (SPAR plus, coupon, conditions, store restrictions) and valid_through (earliest valid_to). Optional budget_cents (0 = none) returns budget {within, over_by_cents, remaining_cents}; optional servings (0 = none) returns per_serving_cents. partial = some lines unpriced (totals exclude them: say so). A line given as an ingredient name is resolved only to a product that IS that ingredient (line.resolved_from, match, other_matches); otherwise it is listed in missing {query, reason}: say it is missing, never substitute. Over budget: budget.over_budget and cheaper_swaps {query, product_id, name, line_cents, saves_cents} to propose. unavailable when no line can be priced. Lines/swaps with archived: true marks a past price from the latest (expired) catalog: say so, never present it as valid now.",
  inputSchema,
  zod,
  run,
};

export const createPriceBasket = (repo?: CatalogRepository) => defineTool(priceBasketSpec, repo);
