/**
 * Inference policy: which products may teach the profile anything.
 *
 * Interactions with products that could reveal health, diet, religion, pregnancy, children in the household or
 * similar personal circumstances are NEVER turned into inferred preferences (no category, brand, line or pack
 * size is learned from them). Dietary needs exist only as explicit settings the user picks. Price sensitivity
 * is explicit only (inferring it could amount to inferring financial hardship); interest in discounts may be
 * inferred because it describes shopping behaviour, not means.
 */
import type { Product } from "@/lib/types";
import { fold } from "@/lib/search/normalize";

/** Categories whose products never feed inference (household-composition signals). */
export const SENSITIVE_CATEGORIES: ReadonlySet<string> = new Set(["otroci", "otroska-hrana"]);

/** Folded substrings that mark a product as sensitive for inference. Kept deliberately broad. */
const SENSITIVE_TERMS = [
  "brez glutena",
  "brezglutensk",
  "gluten free",
  "brez laktoze",
  "lactose free",
  "laktoze prost",
  "dietet",
  "diabet",
  "sladkorn bolez",
  "halal",
  "koser",
  "kosher",
  "vegan",
  "vegetar",
  "otrosk hran",
  "otroska hrana",
  "dojenck",
  "dojencek",
  "baby",
  "plenic",
  "nosecn",
  "inkontinen",
  "lekarn",
  "zdravil",
  "prehransko dopolnilo",
  "prehranska dopolnila",
  "kontracep",
  "kondom",
  "test nosecnosti",
];

const sensitiveCache = new Map<string, boolean>();

/** True when interactions with this product must not create inferred preferences. */
export function isSensitiveProduct(p: Product): boolean {
  const hit = sensitiveCache.get(p.id);
  if (hit !== undefined) return hit;
  const text = fold([p.name, p.brand ?? "", p.line ?? "", p.descriptor ?? "", ...p.aliases, ...p.categories].join(" | "));
  const result = p.categories.some((c) => SENSITIVE_CATEGORIES.has(c)) || SENSITIVE_TERMS.some((t) => text.includes(t));
  sensitiveCache.set(p.id, result);
  return result;
}

/** True when a free category slug may be learned by inference. */
export const isInferableCategory = (slug: string) => !SENSITIVE_CATEGORIES.has(slug);

/** Kinds that can only ever be set explicitly by the user. */
export const EXPLICIT_ONLY_KINDS: ReadonlySet<string> = new Set(["dietary", "priceSensitivity"]);
