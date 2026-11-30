/**
 * Chat V2 catalog tool registry (B4). Every tool: strict JSON input schema, zod parser, ToolResult envelope with
 * ledger facts; validity decisions use ctx.asOf only. `update_session` is not a catalog tool (see the state layer).
 */
import type { ToolDefinition, ToolName } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository } from "@/lib/catalog/repository";
import { createActiveOffers } from "./activeOffers";
import { createCatalogLocation } from "./catalogLocation";
import { createCompareProducts } from "./compareProducts";
import { createFindAlternatives } from "./findAlternatives";
import { createFindRecipes } from "./findRecipes";
import { createPriceBasket } from "./priceBasket";
import { createProductDetails } from "./productDetails";
import { createSearchProducts } from "./searchProducts";

/** All catalog tools bound to `repo` (default: the lazily loaded JSON repository). */
export function createCatalogTools(repo?: CatalogRepository): ToolDefinition[] {
  return [
    createSearchProducts(repo),
    createProductDetails(repo),
    createActiveOffers(repo),
    createCompareProducts(repo),
    createFindAlternatives(repo),
    createPriceBasket(repo),
    createCatalogLocation(repo),
    createFindRecipes(repo),
  ];
}

export const CATALOG_TOOLS: ToolDefinition[] = createCatalogTools();

export function getTool(name: ToolName | string): ToolDefinition | undefined {
  return CATALOG_TOOLS.find((t) => t.name === name);
}
