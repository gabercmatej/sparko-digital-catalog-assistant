import type { ToolResult } from "./contracts";

/**
 * A per-person amount is a verified total divided by a count the USER stated (ruling E4.1). find_recipes divides by
 * the recipe's own servings when none was asked, and the model may pass servings nobody asked for: then "na osebo
 * 2,54 €" answers a question the user never asked with a count they never gave. Such a per-person amount is removed
 * from the data the model sees and from the facts the ledger accepts, so the validator drops it if the model divides
 * anyway. `statedCounts`: TurnLedger.statedCounts() (this turn's counts and the session's servings). Returns the
 * result to use (a copy when something was removed; tool data is never mutated).
 */
export function gatePerPerson<R extends ToolResult<unknown>>(tool: string, result: R, statedCounts: number[]): R {
  if (!result.ok || (tool !== "find_recipes" && tool !== "price_basket")) return result;
  const stated = new Set(statedCounts);
  if (tool === "find_recipes") {
    const data = result.data as { recipes?: { recipe_id: string; per_person?: { count: number } | null }[] } | null;
    const drop = new Set((data?.recipes ?? []).filter((r) => r.per_person && !stated.has(r.per_person.count)).map((r) => r.recipe_id));
    if (!drop.size || !data?.recipes) return result;
    return {
      ...result,
      data: { ...data, recipes: data.recipes.map((r) => (drop.has(r.recipe_id) ? { ...r, per_person: null } : r)) },
      facts: result.facts.filter((f) => !(f.kind === "total" && [...drop].some((id) => f.ref === `${id}:per_person`))),
    } as R;
  }
  const data = result.data as { servings?: { servings: number } | null; per_person?: { count: number } | null } | null;
  const count = data?.servings?.servings ?? data?.per_person?.count;
  if (count === undefined || stated.has(count)) return result;
  return {
    ...result,
    data: { ...data, servings: null, per_person: null },
    facts: result.facts.filter((f) => !(f.kind === "total" && f.ref === "basket_per_serving")),
  } as R;
}

/**
 * R7-2: find_recipes lists recipes above the budget with their total only; "6,57 € … 1,57 € več od proračuna" then
 * quotes an amount no fact backs. Each over-budget recipe gets its excess (total − budget) as a typed field
 * (`over_by_cents`, so the model quotes it) and a "difference" fact (ref = recipe_id); any other difference stays
 * unverified. Returns the result to use (a copy when something was added; tool data is never mutated).
 */
export function addOverBudgetDifference<R extends ToolResult<unknown>>(tool: string, result: R): R {
  if (!result.ok || tool !== "find_recipes") return result;
  const budget = result.facts.find((f) => f.kind === "total" && f.ref === "recipe_budget" && f.label === "budget");
  const data = result.data as { over_budget?: { recipe_id: string; total_cents: number }[] } | null;
  if (!budget || budget.kind !== "total" || !data?.over_budget?.length) return result;
  const over = data.over_budget.filter((o) => o.total_cents > budget.cents);
  if (!over.length) return result;
  return {
    ...result,
    data: { ...data, over_budget: data.over_budget.map((o) => (o.total_cents > budget.cents ? { ...o, over_by_cents: o.total_cents - budget.cents } : o)) },
    facts: [...result.facts, ...over.map((o) => ({ kind: "total" as const, ref: o.recipe_id, cents: o.total_cents - budget.cents, label: "difference" as const }))],
  } as R;
}
