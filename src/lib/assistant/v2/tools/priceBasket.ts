import { z } from "zod";
import type { LedgerFact, ToolContext, ToolDefinition } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository, OfferView } from "@/lib/catalog/repository";
import { basketTotals, linePrice, productContent, type PricedLine } from "@/lib/pricing";
import type { Product } from "@/lib/types";
import { archiveMark, defineTool, retainedLabel, err, ok, perPerson, pickOffer, upcomingHint, type PerPerson } from "./common";
import { resolveIngredient, type IngredientHit } from "./ingredients";
import { s } from "./schema";

const lineZod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  packs: z.int().min(1).max(99),
  /** 0 / null / missing = whole packs; otherwise the weight in grams (by-weight offers, or packs covering it). */
  grams: z.int().min(0).max(50_000).nullish().transform((v) => (v ? v : null)),
});

/**
 * A line whose product_id is one of these words means "the current shopping list": price the session basket
 * (existing_lines, injected by the orchestrator) together with the other lines. Zero grammar cost (sentinel).
 */
const EXISTING_SENTINEL = /^(@?basket|@?kosarica|@?košarica|@?seznam|@?existing|@?obstojeca|@?obstoječa)$/i;

const zod = z.strictObject({
  lines: z.array(lineZod).min(1).max(30),
  /** 0 / null / missing = no budget. */
  budget_cents: z.int().min(0).max(10_000_000).nullish().transform((v) => (v ? v : null)),
  /** 0 / null / missing = no per-serving split. */
  servings: z.int().min(0).max(100).nullish().transform((v) => (v ? v : null)),
  // Not in the strict schema (grammar size). add_to_existing (or a sentinel line "basket" / "košarica") prices
  // existing_lines + lines together; existing_lines are the session basket's to_buy lines, injected by Chat.
  add_to_existing: z.boolean().nullish().transform((v) => v ?? false),
  existing_lines: z.array(lineZod).max(60).nullish().transform((v) => v ?? null),
});

const inputSchema = s.object({
  lines: s.array(
    s.object({
      product_id: s.string("Catalog product id from a previous tool result, or a plain ingredient name (e.g. mleto meso) to resolve to a current product."),
      packs: s.int("Number of packs, 1-99 (1 when grams is set)."),
      grams: s.int("Weight in grams when the user asks by weight (e.g. 1500 for 1,5 kg mletega mesa); 0 = whole packs."),
    }),
    "1-30 basket lines. Repeated product ids are summed. A line with product_id 'basket' adds the other lines to the user's current shopping list (priced together).",
  ),
  budget_cents: s.int("User budget in euro cents (e.g. 2000 = 20,00 EUR); 0 = no budget."),
  servings: s.int("Number of servings / people to split the total across, 1-100; 0 = no split."),
});

/** What the user said about the SPAR plus card: "yes" / "no" / "not_selected" (never assume either way). */
export type UserCard = "yes" | "no" | "not_selected";
export const userCardOf = (spPlus: boolean | null | undefined): UserCard => (spPlus === true ? "yes" : spPlus === false ? "no" : "not_selected");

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
  /** The line's price applies with the SPAR plus card (a condition of the offer, not a claim about the user). */
  spar_plus_required: boolean;
  /** Archive mode: the offer is from the latest expired catalogs (a past price; never say it is valid now). */
  archived?: true;
  /** Retention policy: catalog + printed validity of an expired-retained offer; cite it, never call it current. */
  catalog_title?: string;
  validity_label?: string;
  /** Present when the line was asked by weight (grams > 0). */
  weight?: BasketWeight;
  /** add_to_existing only: "existing" = already on the list, "added" = new, "both" = existing_packs + the added packs. */
  origin?: "existing" | "added" | "both";
  /** origin "both": packs that were already on the list (packs = existing_packs + added). */
  existing_packs?: number;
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
export type UnpricedBasketLine = { product_id: string; packs: number; reason: "not_found" | "no_current_offer" | "weight_priced_unknown_weight" | "not_sold_by_weight" };
/**
 * A line asked by weight. by_weight: the offer is priced per kg / 100 g, line_cents = that price × grams (rounded to
 * whole cents, packs = 1). whole_packs: a fixed pack of pack_grams; packs = ceil(grams / pack_grams), so the line
 * covers at least the asked weight (covered_grams).
 */
export type BasketWeight =
  | { grams: number; mode: "by_weight"; price_per_kg_cents: number; rounding: "half_up_to_cent" }
  | { grams: number; mode: "whole_packs"; pack_grams: number; covered_grams: number };
/** add_to_existing: what was merged. applied false = no session basket was available (only the new lines priced). */
export type BasketExisting = { applied: boolean; existing_line_count: number; added_line_count: number; reason: "no_existing_basket" | null };
export type BasketRequirement =
  | { kind: "spar_plus"; offer_id: string; product_id: string; spar_plus_missing: boolean; user_card: UserCard }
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
  /** total_cents split across the servings / persons (half up to whole cents); null when no servings were given. */
  per_person: PerPerson | null;
  /** True when some lines could not be priced: totals then cover only the priced lines. */
  partial: boolean;
  /** Free-text ingredients with no current product that IS the ingredient (also listed in unpriced). */
  missing: MissingIngredient[];
  /** Only when over budget: cheaper same-ingredient products for resolved lines, biggest saving first. */
  cheaper_swaps: CheaperSwap[];
  /** Null unless add_to_existing / a 'basket' line was used. */
  existing: BasketExisting | null;
};

type MergedLine = { productId: string; packs: number; grams: number | null; origin: "existing" | "added" | "both"; existingPacks: number };

/** Merges existing (session) lines and the asked lines; repeated product ids are summed (first-occurrence order). */
export function mergeBasketLines(
  lines: readonly { product_id: string; packs: number; grams: number | null }[],
  existing: readonly { product_id: string; packs: number; grams: number | null }[] | null,
  addToExisting: boolean,
): { merged: MergedLine[]; existing: BasketExisting | null } {
  const sentinel = lines.some((l) => EXISTING_SENTINEL.test(l.product_id.trim()));
  const asked = lines.filter((l) => !EXISTING_SENTINEL.test(l.product_id.trim()));
  const add = addToExisting || sentinel;
  const map = new Map<string, MergedLine>();
  const put = (l: { product_id: string; packs: number; grams: number | null }, origin: "existing" | "added") => {
    const key = l.grams ? `${l.product_id}\u0000g` : l.product_id;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { productId: l.product_id, packs: l.grams ? 1 : l.packs, grams: l.grams, origin, existingPacks: origin === "existing" ? l.packs : 0 });
      return;
    }
    if (l.grams) prev.grams = (prev.grams ?? 0) + l.grams;
    else prev.packs += l.packs;
    if (origin === "existing") prev.existingPacks += l.packs;
    if (prev.origin !== origin) prev.origin = "both";
  };
  const ex = add && existing?.length ? existing.filter((l) => !EXISTING_SENTINEL.test(l.product_id.trim())) : [];
  for (const l of ex) put(l, "existing");
  for (const l of asked) put(l, "added");
  const info: BasketExisting | null = add
    ? { applied: ex.length > 0, existing_line_count: ex.length, added_line_count: asked.length, reason: ex.length ? null : "no_existing_basket" }
    : null;
  return { merged: [...map.values()], existing: info };
}

/** Grams → line price. Null pricing (with a reason) when the product cannot be bought by weight. */
function weightPrice(
  offer: OfferView["offer"],
  product: Product,
  grams: number,
): { lp: PricedLine; weight: BasketWeight; perKgCents: number | null } | { reason: "not_sold_by_weight" | "weight_priced_unknown_weight" } {
  const halfUp = (num: number, den: number) => Math.floor((num * 2 + den) / (2 * den));
  if (offer.priceUnit === "kg" || offer.priceUnit === "100g") {
    const den = offer.priceUnit === "kg" ? 1000 : 100;
    const lineCents = halfUp(offer.priceCents * grams, den);
    const reg = offer.regularPriceCents === null ? null : halfUp(offer.regularPriceCents * grams, den);
    const perKg = offer.priceUnit === "kg" ? offer.priceCents : offer.priceCents * 10;
    return {
      lp: { priced: true, packs: 1, unitCents: lineCents, lineCents, regularLineCents: reg, basis: "computed" },
      weight: { grams, mode: "by_weight", price_per_kg_cents: perKg, rounding: "half_up_to_cent" },
      perKgCents: perKg,
    };
  }
  const c = productContent(product);
  if (!c || c.dim !== "mass") return { reason: "not_sold_by_weight" };
  const packs = Math.ceil(grams / c.amount);
  if (packs < 1 || packs > 99) return { reason: "not_sold_by_weight" };
  const lp = linePrice(offer, product, packs);
  if (!lp.priced) return { reason: "weight_priced_unknown_weight" };
  return { lp, weight: { grams, mode: "whole_packs", pack_grams: c.amount, covered_grams: c.amount * packs }, perKgCents: null };
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  // Merge the session basket (add_to_existing) and repeated product ids (keeps first-occurrence order).
  const { merged, existing } = mergeBasketLines(input.lines, input.existing_lines, input.add_to_existing);

  const lines: BasketLine[] = [];
  const priced: PricedLine[] = [];
  const views: OfferView[] = [];
  const unpriced: UnpricedBasketLine[] = [];
  const requires: BasketRequirement[] = [];
  const facts: LedgerFact[] = [];
  const missing: MissingIngredient[] = [];
  const alternatives = new Map<BasketLine, Product[]>();

  for (const m of merged) {
    const { productId, packs } = m;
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
    let lp: PricedLine;
    let weight: BasketWeight | undefined;
    let perKgCents: number | null = null;
    if (m.grams) {
      const w = weightPrice(v.offer, v.product, m.grams);
      if ("reason" in w) {
        unpriced.push({ product_id: productId, packs, reason: w.reason });
        continue;
      }
      ({ lp, weight, perKgCents } = w);
    } else {
      const p = linePrice(v.offer, v.product, packs);
      if (!p.priced) {
        unpriced.push({ product_id: productId, packs, reason: p.reason === "invalid_packs" ? "no_current_offer" : p.reason });
        continue;
      }
      lp = p;
    }
    priced.push(lp);
    views.push(v);
    const line: BasketLine = {
      product_id: product.id,
      name: product.name,
      offer_id: v.offer.id,
      catalog_id: v.catalog.id,
      packs: lp.packs,
      unit_cents: lp.unitCents,
      line_cents: lp.lineCents,
      regular_line_cents: lp.regularLineCents,
      basis: lp.basis,
      valid_to: v.window.to,
      spar_plus_required: v.offer.conditions.spPlusRequired === true,
      ...archiveMark(v),
      ...retainedLabel(v),
      ...(weight ? { weight } : {}),
      ...(existing ? { origin: m.origin } : {}),
      ...(existing && m.origin === "both" ? { existing_packs: m.existingPacks } : {}),
    };
    if (resolved) {
      line.resolved_from = resolved.from;
      line.match = resolved.match;
      line.other_matches = resolved.others.map((o) => ({ product_id: o.id, name: o.name }));
      alternatives.set(line, resolved.others);
    }
    lines.push(line);
    facts.push({ kind: "price", productId: product.id, offerId: v.offer.id, cents: lp.unitCents, label: "price", per: "pack" });
    facts.push({ kind: "quantity", productId: product.id, amount: lp.packs, unit: "pack" });
    if (weight) {
      facts.push({ kind: "quantity", productId: product.id, amount: weight.grams, unit: "g" });
      if (weight.mode === "whole_packs") facts.push({ kind: "quantity", productId: product.id, amount: weight.covered_grams, unit: "g" });
      if (perKgCents !== null) facts.push({ kind: "price", productId: product.id, offerId: v.offer.id, cents: perKgCents, label: "unit", per: "kg" });
    }
    if (existing && m.origin === "both" && !weight) {
      facts.push({ kind: "quantity", productId: product.id, amount: m.existingPacks, unit: "pack" });
      facts.push({ kind: "quantity", productId: product.id, amount: lp.packs - m.existingPacks, unit: "pack" });
    }
    facts.push({ kind: "total", ref: product.id, cents: lp.lineCents, label: "line" });
    facts.push({ kind: "date", ref: v.offer.id, iso: v.window.to, label: "valid_to" });
    const c = v.offer.conditions;
    const ids = { offer_id: v.offer.id, product_id: product.id };
    if (c.spPlusRequired) requires.push({ kind: "spar_plus", ...ids, spar_plus_missing: userCardOf(ctx.spPlus) === "no", user_card: userCardOf(ctx.spPlus) });
    if (c.couponRequired) requires.push({ kind: "coupon", ...ids });
    if (c.note) requires.push({ kind: "condition", ...ids, note: c.note });
    if (v.offer.availability.restricted) requires.push({ kind: "restriction", ...ids, note: v.offer.availability.note ?? v.catalog.availability ?? "restricted" });
  }

  if (merged.length === 0) {
    // Only a 'basket' line and no session basket to add to: nothing to price (never invent a list).
    return err(ctx, "invalid_input", "No current shopping list is available and no other lines were given.", { existing });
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
        if (line.weight?.mode === "by_weight") continue;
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
    servings = { servings: input.servings, per_serving_cents: perPerson(totals.totalCents, input.servings)!.cents, rounding: "half_up_to_cent" };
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
    per_person: input.servings !== null ? perPerson(totals.totalCents, input.servings) : null,
    partial: unpriced.length > 0,
    missing,
    cheaper_swaps: swaps,
    existing,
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
    "Price a basket of 1-30 lines {product_id, packs 1-99, grams} with the offers valid today. grams > 0 (e.g. 1,5 kg = 1500) prices by weight: line.weight {mode by_weight: price_per_kg_cents × grams; mode whole_packs: packs rounded up to cover the weight, covered_grams}. A line {product_id: 'basket'} adds the other lines to the user's current shopping list: every list line is priced again (line.origin existing / added / both with existing_packs; existing.applied false = no list was available, say so). Returns per-line unit/line/regular cents, total_cents, regular_total_cents and savings_cents (null when any regular price is unknown), unpriced lines with reasons, requires (SPAR plus, coupon, conditions, store restrictions) and valid_through (earliest valid_to). Optional budget_cents (0 = none) returns budget {within, over_by_cents, remaining_cents}; optional servings (0 = none) returns per_serving_cents and per_person {cents, total_cents, count}: quote it, never divide yourself. partial = some lines unpriced (totals exclude them: say so). A line given as an ingredient name is resolved only to a product that IS that ingredient (line.resolved_from, match, other_matches); otherwise it is listed in missing {query, reason}: say it is missing, never substitute. Over budget: budget.over_budget and cheaper_swaps {query, product_id, name, line_cents, saves_cents} to propose. unavailable when no line can be priced. Lines/swaps with archived: true marks a past price from the latest (expired) catalog: say so, never present it as valid now.",
  inputSchema,
  zod,
  run,
};

export const createPriceBasket = (repo?: CatalogRepository) => defineTool(priceBasketSpec, repo);

/**
 * The session's budget goes into every price_basket call that names none, so each re-pricing of the list carries
 * budget.remaining_cents / over_by_cents (the model never subtracts). An explicit budget_cents of the call wins.
 */
export function withSessionBudget(tool: ToolDefinition, getBudget: () => number | null | undefined): ToolDefinition {
  if (tool.name !== "price_basket") return tool;
  return {
    ...tool,
    run: (value: unknown, ctx: ToolContext) => {
      const budget = getBudget();
      const v = value && typeof value === "object" ? (value as Record<string, unknown>) : null;
      if (!budget || !v || (typeof v.budget_cents === "number" && v.budget_cents > 0)) return tool.run(value, ctx);
      return tool.run({ ...v, budget_cents: budget }, ctx);
    },
  };
}
