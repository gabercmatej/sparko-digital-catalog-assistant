/**
 * Strict JSON Schema builders for Anthropic tool `input_schema` (strict tool use): every object has
 * additionalProperties:false and lists every property as required. Numeric / length constraints (minimum, maxItems,
 * pattern …) are deliberately NOT emitted — they are enforced by the zod parsers and stated in the descriptions.
 *
 * Union budget: strict tools together may declare at most STRICT_UNION_BUDGET union-typed parameters (nullable or
 * anyOf), across ALL tools sent in one request. Catalog tools therefore avoid unions entirely: "none / all" is a
 * sentinel value instead of null (empty array, "" string, 0, enum value "all"); the zod parsers still accept null
 * and missing values for robustness. The nullable builders remain for tools that really need them; nullableEnum
 * emits anyOf because the API rejects `{type:["string","null"], enum}`.
 */
export type JsonSchema = Record<string, unknown>;

/** API limit on union-typed parameters across all strict tools of one request. */
export const STRICT_UNION_BUDGET = 16;

export const s = {
  string: (description: string): JsonSchema => ({ type: "string", description }),
  nullableString: (description: string): JsonSchema => ({ type: ["string", "null"], description }),
  int: (description: string): JsonSchema => ({ type: "integer", description }),
  bool: (description: string): JsonSchema => ({ type: "boolean", description }),
  nullableInt: (description: string): JsonSchema => ({ type: ["integer", "null"], description }),
  nullableBool: (description: string): JsonSchema => ({ type: ["boolean", "null"], description }),
  enumOf: (values: readonly string[], description: string): JsonSchema => ({ type: "string", enum: [...values], description }),
  nullableEnum: (values: readonly string[], description: string): JsonSchema => ({ description, anyOf: [{ type: "string", enum: [...values] }, { type: "null" }] }),
  array: (items: JsonSchema, description: string): JsonSchema => ({ type: "array", items, description }),
  nullableArray: (items: JsonSchema, description: string): JsonSchema => ({ type: ["array", "null"], items, description }),
  object: (properties: Record<string, JsonSchema>, description?: string): JsonSchema => ({
    type: "object",
    ...(description ? { description } : {}),
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  }),
};

const FORBIDDEN = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minItems", "maxItems", "minLength", "maxLength", "pattern", "format", "multipleOf"];

/** Problems that make a schema non-strict or API-invalid (used by tests). Empty array = strict. */
export function strictSchemaProblems(schema: unknown, path = "$"): string[] {
  const out: string[] = [];
  if (!schema || typeof schema !== "object") return out;
  const node = schema as Record<string, unknown>;
  for (const k of FORBIDDEN) if (k in node) out.push(`${path}: forbidden keyword ${k}`);
  const type = node.type;
  const isObject = type === "object" || (Array.isArray(type) && type.includes("object"));
  if (isObject) {
    if (node.additionalProperties !== false) out.push(`${path}: additionalProperties must be false`);
    const props = (node.properties ?? {}) as Record<string, unknown>;
    const req = new Set((node.required as string[] | undefined) ?? []);
    for (const key of Object.keys(props)) {
      if (!req.has(key)) out.push(`${path}.${key}: not required`);
      out.push(...strictSchemaProblems(props[key], `${path}.${key}`));
    }
  }
  if (node.items) out.push(...strictSchemaProblems(node.items, `${path}[]`));
  if (Array.isArray(type) && Array.isArray(node.enum)) out.push(`${path}: type array combined with enum (use anyOf)`);
  if (Array.isArray(node.enum) && node.enum.includes(null) && !Array.isArray(type)) out.push(`${path}: enum contains null (use anyOf with {type:"null"})`);
  if (node.anyOf !== undefined) {
    if (!Array.isArray(node.anyOf) || node.anyOf.length < 2) out.push(`${path}: anyOf needs at least two branches`);
    else node.anyOf.forEach((b, i) => out.push(...strictSchemaProblems(b, `${path}|${i}`)));
  }
  return out;
}

/** Union-typed parameters (a type array with more than one type, or an anyOf) anywhere in a schema. */
export function countUnions(schema: unknown): number {
  if (Array.isArray(schema)) return schema.reduce((a: number, x) => a + countUnions(x), 0);
  if (!schema || typeof schema !== "object") return 0;
  const o = schema as Record<string, unknown>;
  let c = (Array.isArray(o.type) && o.type.length > 1) || Array.isArray(o.anyOf) ? 1 : 0;
  for (const [k, v] of Object.entries(o)) if (k !== "enum") c += countUnions(v);
  return c;
}

/** Union count across a whole tool registry (the API budget is per request, not per tool). */
export function registryUnionCount(tools: readonly { inputSchema: unknown }[]): number {
  return tools.reduce((a, t) => a + countUnions(t.inputSchema), 0);
}

/**
 * Rough, offline proxy for the size of the grammar the API compiles from strict tool schemas (all strict tools of a
 * request share one size limit; over it the request fails with 400 "compiled grammar is too large"). Measured
 * against the live API: each scalar / enum property costs about 1 unit (enum length barely matters), an array
 * property about 3, a union about 2 more. Used by a regression test so catalog schemas do not grow unnoticed.
 */
export function grammarWeight(schema: unknown): number {
  if (!schema || typeof schema !== "object") return 0;
  const node = schema as Record<string, unknown>;
  let w = 0;
  if (Array.isArray(node.type) && node.type.length > 1) w += 2;
  if (Array.isArray(node.anyOf)) w += 2 + node.anyOf.reduce((a: number, b) => a + grammarWeight(b), 0);
  const isObject = node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));
  if (isObject) for (const p of Object.values((node.properties ?? {}) as Record<string, unknown>)) w += 1 + grammarWeight(p);
  if (node.items) w += 2 + grammarWeight(node.items);
  return w;
}
