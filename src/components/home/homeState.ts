/**
 * Pure state model of the home page (`/domov`). One source of truth: which top-zone mode is shown
 * (catalog covers or the product list), which category is selected and which discovery (action
 * button) drives the content. The top list AND the bottom rail are derived from the same selector
 * (`visibleIds`), so they can never diverge. No React, no I/O: unit-tested in tests/unit/home-state.test.ts.
 */
import { activeProducts } from "@/lib/activeCatalog";
import { newInCatalog } from "@/lib/assistant/catalogQuery";
import { rankDiscounts } from "@/lib/assistant/discounts";
import { getPrimaryOffer } from "@/lib/catalog";
import { offerPhase } from "@/lib/catalogRetention";
import { categoryLabel } from "@/lib/recommendations";


/** Home lists only current offers (one card per article). */
/** "Kaj je novega v katalogu": printed NOVO badges, else the offers that started with the newest catalogs (same as the chat). */
const newProducts = () => newInCatalog().products;
const productsInCategory = (slug: string) => activeProducts().filter((p) => p.categories.includes(slug));

export type TopMode = "catalogs" | "products";
/** "all" is the "VSI" chip. */
export type CategoryKey = "all" | (string & {});
/** default = unfiltered editorial list; category = a chip / sheet choice; discounts / new = action buttons. */
export type Discovery = "default" | "discounts" | "category" | "new";
export type HomeState = { topMode: TopMode; activeCategory: CategoryKey; activeDiscovery: Discovery };

export type HomeAction =
  | { type: "setTopMode"; mode: TopMode }
  /** "Kaj je najbolj znižano" / "Kaj je novega v katalogu". */
  | { type: "discover"; discovery: "discounts" | "new" }
  /** A category chip or a pick in the category sheet ("all" = VSI). */
  | { type: "selectCategory"; category: CategoryKey }
  /** The rail's "Poglej vse": show what the rail shows in the top zone. */
  | { type: "viewAll" };

/** Upper bound of rail cards (keeps the DOM small). */
export const RAIL_MAX = 20;
export const ALL_CATEGORY = "all";
export const DEFAULT_RAIL_TITLE = "Aktualni izdelki iz kataloga";
/** S6 d-1: the neutral rail title when none of the products shown has a current offer (all expired-retained). */
export const PAST_RAIL_TITLE = "Izdelki iz katalogov";

export const initialHomeState: HomeState = { topMode: "catalogs", activeCategory: ALL_CATEGORY, activeDiscovery: "default" };

/** Categories always offered first (when the catalog has products for them), in this order. */
export const PRIORITY_CATEGORIES = ["zajtrk", "pekovsko", "vecerja", "osnovna-zivila", "mlecni-izdelki"] as const;

/** Real category slugs for the chips and the sheet: the priority ones, then others with >= 2 products (most first). */
export function availableCategories(): string[] {
  const counts = new Map<string, number>();
  for (const p of activeProducts()) for (const c of new Set(p.categories)) counts.set(c, (counts.get(c) ?? 0) + 1);
  const priority = PRIORITY_CATEGORIES.filter((s) => (counts.get(s) ?? 0) > 0) as string[];
  const rest = [...counts.entries()]
    .filter(([slug, n]) => n >= 2 && !priority.includes(slug))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([slug]) => slug);
  return [...priority, ...rest];
}

/** Chip / sheet order: VSI first, then the real categories. */
export function categoryOptions(): { key: CategoryKey; label: string; count: number }[] {
  return [
    { key: ALL_CATEGORY, label: "VSI", count: activeProducts().length },
    ...availableCategories().map((slug) => ({ key: slug, label: capitalize(categoryLabel(slug)), count: productsInCategory(slug).length })),
  ];
}

function capitalize(s: string): string {
  return s.charAt(0).toLocaleUpperCase("sl") + s.slice(1);
}

export function homeReducer(state: HomeState, action: HomeAction): HomeState {
  switch (action.type) {
    case "setTopMode":
      // Back to the catalogs resets every filter; Izdelki keeps what is selected (default: VSI).
      return action.mode === "products" ? { ...state, topMode: "products" } : initialHomeState;
    case "discover":
      return { topMode: "products", activeCategory: ALL_CATEGORY, activeDiscovery: action.discovery };
    case "selectCategory":
      return { topMode: "products", activeCategory: action.category, activeDiscovery: "category" };
    case "viewAll":
      return { ...state, topMode: "products" };
  }
}

/** Verified, currently valid percent discounts, best first, one entry per product. */
export function discountedProducts(): { productId: string; percent: number }[] {
  const seen = new Set<string>();
  const out: { productId: string; percent: number }[] = [];
  for (const { offer, product } of rankDiscounts({ limit: Infinity })) {
    if (seen.has(product.id)) continue;
    seen.add(product.id);
    out.push({ productId: product.id, percent: offer.discountPercent ?? 0 });
  }
  return out;
}

/** The single selector behind the top list and the rail: the complete product set of the current state. */
export function visibleIds(state: HomeState): string[] {
  switch (state.activeDiscovery) {
    case "discounts":
      return discountedProducts().map((d) => d.productId);
    case "new":
      return newProducts().map((p) => p.id);
    case "category":
      return state.activeCategory === ALL_CATEGORY ? activeProducts().map((p) => p.id) : productsInCategory(state.activeCategory).map((p) => p.id);
    default:
      return activeProducts().map((p) => p.id);
  }
}

/** Top list (products mode): everything in the set; the list scrolls inside its fixed-height box. */
export function topItems(state: HomeState): string[] {
  return visibleIds(state);
}

/** Rail: the same set (editorial order in catalog mode, where no list is on screen), capped. */
export function railItems(state: HomeState): string[] {
  return visibleIds(state.topMode === "catalogs" ? initialHomeState : state).slice(0, RAIL_MAX);
}

function discoveryTitle(state: HomeState, fallback: string): string {
  switch (state.activeDiscovery) {
    case "discounts":
      return "Najbolj znižano";
    case "new":
      return "Novo v katalogu";
    case "category":
      return state.activeCategory === ALL_CATEGORY ? fallback : capitalize(categoryLabel(state.activeCategory));
    default:
      return fallback;
  }
}

/** True when at least one of the given products' primary offers is current on the reference date (offerPhase). */
export function anyCurrent(ids: readonly string[], now?: Date): boolean {
  return ids.some((id) => {
    const o = getPrimaryOffer(id);
    return !!o && offerPhase(o, now) === "current";
  });
}

/**
 * Rail heading. S6 d-1: "Aktualni …" only while at least one card in the rail is current; once every shown offer is past
 * its printed validity (retained catalogs after 2026-12-31) the heading is neutral, never calling expired prices current.
 */
export function railTitle(state: HomeState, now?: Date): string {
  const s = state.topMode === "catalogs" ? initialHomeState : state;
  const t = discoveryTitle(s, anyCurrent(railItems(state), now) ? DEFAULT_RAIL_TITLE : PAST_RAIL_TITLE);
  return s.activeDiscovery === "category" && s.activeCategory !== ALL_CATEGORY ? `${t} iz kataloga` : t;
}

/** Heading of the top list. */
export function topTitle(state: HomeState): string {
  return discoveryTitle(state, "Izdelki iz katalogov");
}
