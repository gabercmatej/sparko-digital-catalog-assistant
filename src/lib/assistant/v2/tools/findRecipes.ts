import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import { recipes as catalogRecipes } from "@/lib/catalog";
import { archiveCatalogIds, type CatalogRepository, type OfferView } from "@/lib/catalog/repository";
import { basketTotals, linePrice } from "@/lib/pricing";
import { fold } from "@/lib/search/normalize";
import type { Recipe } from "@/lib/types";
import { archiveMark, defineTool, err, ok, upcomingHint } from "./common";
import { s } from "./schema";

/** max_total_cents: 0 (sentinel, no union in the JSON schema) or null = no budget. */
const zod = z.strictObject({
  query: z.string().trim().max(200),
  max_total_cents: z
    .int()
    .min(0)
    .max(1_000_000)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null)),
});

const inputSchema = s.object({
  query: s.string("What the user wants to cook or eat, e.g. 'večerja za 4', 'kosilo s testeninami in gobami', 'zajtrk z jogurtom'. May be empty to list all recipes."),
  max_total_cents: s.int("Budget for the whole recipe in cents; 0 = no budget."),
});

export type RecipeIngredientLine = {
  product_id: string;
  name: string;
  offer_id: string;
  catalog_id: string;
  packs: number;
  unit_cents: number;
  line_cents: number;
  regular_line_cents: number | null;
  required_quantity: string;
  conversion_note: string;
  spar_plus_required: boolean;
  valid_to: string;
  /** Archive mode: the offer is from the latest expired catalogs (a past price; never say it is valid now). */
  archived?: true;
};

export type RecipeDto = {
  recipe_id: string;
  title: string;
  kind: Recipe["kind"];
  servings: number;
  minutes: number | null;
  lines: RecipeIngredientLine[];
  total_cents: number;
  /** Null when any line lacks a verified regular price. */
  regular_total_cents: number | null;
  savings_cents: number | null;
  within_budget: boolean | null;
  pantry_assumptions: string[];
  steps: string[];
  valid_through: string;
  /** Archive mode: priced with offers of the latest expired catalogs (a past total; never say it is valid now). */
  archived?: true;
};

export type RecipesData = {
  recipes: RecipeDto[];
  /** Recipes matching the query but over max_total_cents (cheapest first), so the reply can say so honestly. */
  over_budget: { recipe_id: string; title: string; total_cents: number }[];
  /** Recipes matching the query whose ingredients are not all on offer today. */
  unavailable_count: number;
};

const KIND_WORDS: Record<Recipe["kind"], RegExp> = {
  dinner: /\b(vecerj|vecer|dinner)/,
  lunch: /\b(kosil|lunch|obed)/,
  breakfast: /\b(zajtrk|breakfast)/,
};

const STOP = new Set(["kaj", "za", "na", "in", "z", "s", "ali", "nekaj", "kuhat", "kuhati", "skuhat", "skuhati", "jest", "jesti", "do", "evrov", "eur", "osebe", "oseb", "osebo", "dva", "dve", "stiri", "tri", "je", "bi", "mi", "kako", "recept", "recepti", "obrok", "meni", "cenejsega", "cenejse", "ceneje", "poceni"]);

function words(text: string): string[] {
  return fold(text)
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));
}

function stem(w: string): string {
  return w.length > 5 ? w.slice(0, w.length - 2) : w.slice(0, Math.max(3, w.length - 1));
}

/** Relevance score; null when the query names a different meal kind or nothing of the recipe. */
function score(recipe: Recipe, lineNames: string[], query: string): number | null {
  const q = ` ${fold(query).replace(/[^a-z0-9]+/g, " ")} `;
  const kinds = (Object.keys(KIND_WORDS) as Recipe["kind"][]).filter((k) => KIND_WORDS[k].test(q));
  const qWords = words(query).filter((w) => !Object.values(KIND_WORDS).some((re) => re.test(` ${w}`)));
  if (kinds.length && !kinds.includes(recipe.kind)) return null;
  const hay = words([recipe.title, ...lineNames].join(" "));
  let hits = 0;
  for (const w of qWords) if (hay.some((h) => h.startsWith(stem(w)) || w.startsWith(stem(h)))) hits++;
  if (kinds.length) return 10 + hits;
  if (qWords.length === 0) return 1;
  return hits > 0 ? hits : null;
}

async function currentView(repo: CatalogRepository, offerId: string, asOf: string): Promise<OfferView | null> {
  const offer = await repo.getOffer(offerId);
  if (!offer) return null;
  const views = await repo.getOffersForProduct(offer.productId, asOf);
  const current = views.find((v) => v.offer.id === offerId && v.status === "current");
  if (current) return current;
  // Archive mode: an ingredient offer of the latest expired catalogs prices the recipe (marked status expired).
  const archived = new Set(await archiveCatalogIds(repo, asOf));
  return views.find((v) => v.offer.id === offerId && v.status === "expired" && archived.has(v.catalog.id)) ?? null;
}

async function priceRecipe(repo: CatalogRepository, r: Recipe, asOf: string): Promise<{ dto: Omit<RecipeDto, "within_budget">; views: OfferView[] } | null> {
  const lines: RecipeIngredientLine[] = [];
  const views: OfferView[] = [];
  for (const ing of r.ingredients) {
    const v = await currentView(repo, ing.offerId, asOf);
    if (!v) return null;
    const lp = linePrice(v.offer, v.product, ing.packsNeeded);
    if (!lp.priced) return null;
    views.push(v);
    lines.push({
      product_id: v.product.id,
      name: v.product.name,
      offer_id: v.offer.id,
      catalog_id: v.catalog.id,
      packs: ing.packsNeeded,
      unit_cents: lp.unitCents,
      line_cents: lp.lineCents,
      regular_line_cents: lp.regularLineCents,
      required_quantity: ing.requiredQuantity,
      conversion_note: ing.conversionNote,
      spar_plus_required: v.offer.conditions.spPlusRequired,
      valid_to: v.window.to,
      ...archiveMark(v),
    });
  }
  const t = basketTotals(lines.map((l) => ({ lineCents: l.line_cents, regularLineCents: l.regular_line_cents })));
  return {
    dto: {
      recipe_id: r.id,
      title: r.title,
      kind: r.kind,
      servings: r.servings,
      minutes: r.minutes,
      lines,
      total_cents: t.totalCents,
      regular_total_cents: t.regularTotalCents,
      savings_cents: t.savingsCents,
      pantry_assumptions: r.pantryAssumptions,
      steps: r.steps,
      valid_through: lines.map((l) => l.valid_to).sort()[0],
      ...(lines.some((l) => l.archived) ? { archived: true as const } : {}),
    },
    views,
  };
}

/** Exposed for tests: the recipe list is injectable. */
export async function findRecipesWith(all: readonly Recipe[], input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const budget = input.max_total_cents;
  const scored: { r: Recipe; score: number; priced: NonNullable<Awaited<ReturnType<typeof priceRecipe>>> }[] = [];
  let unavailable = 0;
  for (const r of all) {
    const priced = await priceRecipe(repo, r, ctx.asOf);
    const names = priced ? priced.dto.lines.map((l) => l.name) : [];
    const sc = score(r, names, input.query);
    if (sc === null) continue;
    if (!priced) {
      unavailable++;
      continue;
    }
    scored.push({ r, score: sc, priced });
  }
  scored.sort((a, b) => b.score - a.score || a.priced.dto.total_cents - b.priced.dto.total_cents);
  const within = scored.filter((x) => budget === null || x.priced.dto.total_cents <= budget);
  const over = budget === null ? [] : scored.filter((x) => x.priced.dto.total_cents > budget).sort((a, b) => a.priced.dto.total_cents - b.priced.dto.total_cents);
  if (within.length === 0 && over.length === 0) {
    return err(ctx, "not_found", unavailable ? `Matching recipes exist, but not all their ingredients are on offer on ${ctx.asOf}.` : "No catalog recipe matches the query.", {
      ...(await upcomingHint(repo, ctx.asOf)),
      unavailable_count: unavailable,
    });
  }
  const chosen = within.slice(0, 3);
  const facts: LedgerFact[] = [];
  for (const { priced } of chosen) {
    const d = priced.dto;
    for (const l of d.lines) {
      facts.push({ kind: "price", productId: l.product_id, offerId: l.offer_id, cents: l.unit_cents, label: "price", per: "pack" });
      if (l.regular_line_cents !== null) facts.push({ kind: "price", productId: l.product_id, offerId: l.offer_id, cents: l.regular_line_cents / l.packs, label: "regular", per: "pack" });
      facts.push({ kind: "quantity", productId: l.product_id, amount: l.packs, unit: "pack" });
      facts.push({ kind: "total", ref: l.product_id, cents: l.line_cents, label: "line" });
      facts.push({ kind: "date", ref: l.offer_id, iso: l.valid_to, label: "valid_to" });
    }
    facts.push({ kind: "total", ref: d.recipe_id, cents: d.total_cents, label: "total" });
    if (d.regular_total_cents !== null) facts.push({ kind: "total", ref: d.recipe_id, cents: d.regular_total_cents, label: "regular_total" });
    if (d.savings_cents !== null) facts.push({ kind: "total", ref: d.recipe_id, cents: d.savings_cents, label: "savings" });
    if (budget !== null) facts.push({ kind: "total", ref: d.recipe_id, cents: budget - d.total_cents, label: "difference" });
    facts.push({ kind: "count", ref: `${d.recipe_id}:servings`, value: d.servings });
    if (d.minutes !== null) facts.push({ kind: "count", ref: `${d.recipe_id}:minutes`, value: d.minutes });
    facts.push({ kind: "date", ref: d.recipe_id, iso: d.valid_through, label: "valid_to" });
  }
  for (const { priced } of over.slice(0, 2)) facts.push({ kind: "total", ref: priced.dto.recipe_id, cents: priced.dto.total_cents, label: "total" });
  if (budget !== null) facts.push({ kind: "total", ref: "recipe_budget", cents: budget, label: "budget" });

  const data: RecipesData = {
    recipes: chosen.map((x) => ({ ...x.priced.dto, within_budget: budget === null ? null : x.priced.dto.total_cents <= budget })),
    over_budget: over.slice(0, 2).map((x) => ({ recipe_id: x.priced.dto.recipe_id, title: x.priced.dto.title, total_cents: x.priced.dto.total_cents })),
    unavailable_count: unavailable,
  };
  const views = chosen.flatMap((x) => x.priced.views);
  return ok(
    ctx,
    views.map((v) => v.catalog.id),
    data,
    facts,
    views.map((v) => v.product.id),
    views.map((v) => v.offer.id),
  );
}

export const findRecipesSpec = {
  name: "find_recipes" as const,
  description:
    "Find catalog recipes (breakfast / lunch / dinner) whose ingredients are all on offer today and price them in whole packs. Use for meal, lunch, dinner, breakfast and budget-meal questions. Returns up to 3 recipes with ingredient lines (product_id, offer_id, packs, unit/line cents), total_cents, regular_total_cents and savings_cents (null when unknown), servings, minutes, pantry assumptions, steps and valid_through; over_budget lists matching recipes above max_total_cents. not_found when nothing matches. Recipes/lines with archived: true marks a past price from the latest (expired) catalog: say so, never present it as valid now.",
  inputSchema,
  zod,
  run: (input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) => findRecipesWith(catalogRecipes, input, ctx, repo),
};

export const createFindRecipes = (repo?: CatalogRepository) => defineTool(findRecipesSpec, repo);
