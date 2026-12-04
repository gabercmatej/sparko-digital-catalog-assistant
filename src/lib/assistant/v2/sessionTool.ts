/**
 * C3 — the `update_session` tool: lets the model record what it understood (goal, constraints, focus, summary).
 * userId / conversationId are never parameters: the tool writes into the turn's own working copy (a handle bound
 * by the engine to the authenticated user + conversation), committed once at the end of the turn.
 */
import { z } from "zod";
import { getProduct } from "@/lib/catalog";
import type { LedgerFact, SessionState, ToolDefinition, ToolResult } from "./contracts";
import { resolveOrdinal } from "./state";

export type SessionHandle = { get(): SessionState; set(next: SessionState): void };

const GOALS = ["product_search", "price_check", "comparison", "meal_plan", "list_edit", "other"] as const;
const DIETS = ["vegetarian", "vegan", "lactose_free", "gluten_free", "organic"] as const;
const BANNERS = ["spar", "interspar", "despar", "spar-online"] as const;
const CLEARABLE = ["goal", "budget", "servings", "diet", "exclude", "pack", "banner", "focus"] as const;

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });

const INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    goal_kind: nullable({ type: "string", enum: [...GOALS] }),
    goal_summary: nullable({ type: "string", description: "Kratek opis cilja v slovenščini (do 120 znakov)." }),
    budget_eur: nullable({ type: "number", description: "Proračun v evrih, npr. 10 ali 12.5." }),
    servings: nullable({ type: "integer", description: "Število porcij / oseb." }),
    diet: nullable({ type: "array", items: { type: "string", enum: [...DIETS] } }),
    exclude_terms: nullable({ type: "array", items: { type: "string" }, description: "Sestavine ali izdelki, ki jih uporabnik ne želi." }),
    exclude_product_ids: nullable({ type: "array", items: { type: "string" } }),
    prefer_larger_pack: nullable({ type: "boolean" }),
    banner: nullable({ type: "string", enum: [...BANNERS] }),
    focus_ordinal: nullable({ type: "integer", description: "Zaporedna številka prej prikazanega izdelka (1 = prvi), -1 = zadnji." }),
    focus_product_id: nullable({ type: "string" }),
    summary: nullable({ type: "string", description: "Povzetek pogovora za naslednje poteze (do 300 znakov)." }),
    clear: nullable({ type: "array", items: { type: "string", enum: [...CLEARABLE] }, description: "Omejitve, ki jih uporabnik preklicuje." }),
  },
  required: [
    "goal_kind",
    "goal_summary",
    "budget_eur",
    "servings",
    "diet",
    "exclude_terms",
    "exclude_product_ids",
    "prefer_larger_pack",
    "banner",
    "focus_ordinal",
    "focus_product_id",
    "summary",
    "clear",
  ],
} as const;

const Input = z.object({
  goal_kind: z.enum(GOALS).nullable(),
  goal_summary: z.string().max(400).nullable(),
  budget_eur: z.number().positive().max(10_000).nullable(),
  servings: z.number().int().min(1).max(100).nullable(),
  diet: z.array(z.enum(DIETS)).max(DIETS.length).nullable(),
  exclude_terms: z.array(z.string().min(1).max(60)).max(20).nullable(),
  exclude_product_ids: z.array(z.string().min(1).max(120)).max(50).nullable(),
  prefer_larger_pack: z.boolean().nullable(),
  banner: z.enum(BANNERS).nullable(),
  focus_ordinal: z.number().int().min(-1).max(50).nullable(),
  focus_product_id: z.string().max(120).nullable(),
  summary: z.string().max(1_000).nullable(),
  clear: z.array(z.enum(CLEARABLE)).nullable(),
});
export type UpdateSessionInput = z.infer<typeof Input>;

type UpdateSessionOutput = { constraints: SessionState["constraints"]; goal: SessionState["goal"]; focusProductId: string | null; summary: string };

/** Missing keys are treated as null, so a lenient caller (evals, tests) can send only what changes. */
function parse(raw: unknown): { ok: true; value: UpdateSessionInput } | { ok: false; message: string } {
  const base = Object.fromEntries((INPUT_SCHEMA.required as readonly string[]).map((k) => [k, null]));
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...base, ...(raw as Record<string, unknown>) } : raw;
  const r = Input.safeParse(obj);
  return r.success ? { ok: true, value: r.data } : { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
}

/**
 * `allowFocus`: which product ids may become the focus (the engine passes "shown before or surfaced by a tool this
 * turn"). Without it any catalog product is accepted (unit tests, legacy callers).
 */
export function applySessionUpdate(state: SessionState, input: UpdateSessionInput, allowFocus?: (productId: string) => boolean, allowServings?: (n: number) => boolean): { state: SessionState; error?: string; code?: "not_found" | "invalid_input" } {
  const c = { ...state.constraints };
  const referents = { ...state.referents };
  let goal = state.goal;
  for (const k of input.clear ?? []) {
    if (k === "goal") goal = null;
    if (k === "budget") delete c.budgetCents;
    if (k === "servings") delete c.servings;
    if (k === "diet") delete c.diet;
    if (k === "exclude") {
      delete c.excludeTerms;
      delete c.excludeProductIds;
    }
    if (k === "pack") delete c.preferLargerPack;
    if (k === "banner") delete c.banner;
    if (k === "focus") delete referents.focusProductId;
  }
  if (input.goal_kind) goal = { kind: input.goal_kind, summary: (input.goal_summary ?? goal?.summary ?? "").slice(0, 200) };
  else if (input.goal_summary && goal) goal = { ...goal, summary: input.goal_summary.slice(0, 200) };
  if (input.budget_eur !== null) c.budgetCents = Math.round(input.budget_eur * 100);
  // R7-1: servings only from a number of people the user stated (never a budget: "za 5 jurjev" is 5 €).
  if (input.servings !== null && (!allowServings || allowServings(input.servings))) c.servings = input.servings;
  if (input.diet !== null) c.diet = [...new Set(input.diet)];
  if (input.exclude_terms !== null) c.excludeTerms = [...new Set([...(c.excludeTerms ?? []), ...input.exclude_terms.map((t) => t.trim().toLowerCase()).filter(Boolean)])];
  if (input.exclude_product_ids !== null) {
    const known = input.exclude_product_ids.filter((id) => getProduct(id));
    c.excludeProductIds = [...new Set([...(c.excludeProductIds ?? []), ...known])];
  }
  if (input.prefer_larger_pack !== null) c.preferLargerPack = input.prefer_larger_pack;
  if (input.banner !== null) c.banner = input.banner;
  let error: string | undefined;
  let code: "not_found" | "invalid_input" | undefined;
  if (input.focus_ordinal !== null) {
    const ref = resolveOrdinal(state, input.focus_ordinal);
    if (ref) referents.focusProductId = ref.productId;
    else {
      error = `Izdelka #${input.focus_ordinal} med prej prikazanimi ni (prikazanih: ${state.referents.shown.length}).`;
      code = "not_found";
    }
  }
  if (input.focus_product_id !== null) {
    if (!getProduct(input.focus_product_id)) {
      error = `Neznan productId: ${input.focus_product_id}.`;
      code = "not_found";
    } else if (allowFocus && !allowFocus(input.focus_product_id)) {
      // Only a product the user has seen (shown before) or a tool surfaced this turn can be "the one we talk about".
      error = `productId ${input.focus_product_id} ni med prikazanimi izdelki ali rezultati orodij tega koraka.`;
      code = "invalid_input";
    } else referents.focusProductId = input.focus_product_id;
  }
  const summary = input.summary !== null ? input.summary.slice(0, 600) : state.summary;
  return { state: { ...state, goal, constraints: c, referents, summary }, error, code };
}

export function createUpdateSessionTool(handle: SessionHandle, allowFocus?: (productId: string) => boolean, allowServings?: (n: number) => boolean): ToolDefinition<UpdateSessionInput, UpdateSessionOutput> {
  return {
    name: "update_session",
    description:
      "Zapiše, kar si razumel o pogovoru: cilj, proračun, prehranske omejitve, izključitve, želeno velikost pakiranja, trgovino, izdelek v fokusu (po zaporedni številki prej prikazanih ali productId) in kratek povzetek. Polja, ki se ne spreminjajo, nastavi na null. Uporabi, ko uporabnik doda ali spremeni omejitev; za dejstva o izdelkih uporabi druga orodja.",
    inputSchema: INPUT_SCHEMA as unknown as Record<string, unknown>,
    parse,
    run(raw, ctx): ToolResult<UpdateSessionOutput> {
      // The orchestrator passes the raw model input (the schema has no transforms, so parsing is idempotent).
      const parsed = parse(raw);
      if (!parsed.ok) return { ok: false, asOf: ctx.asOf, code: "invalid_input", message: parsed.message };
      const { state, error, code } = applySessionUpdate(handle.get(), parsed.value, allowFocus, allowServings);
      if (error) return { ok: false, asOf: ctx.asOf, code: code ?? "not_found", message: error };
      handle.set(state);
      const facts: LedgerFact[] = [];
      if (state.constraints.budgetCents !== undefined) facts.push({ kind: "total", ref: "session.budget", cents: state.constraints.budgetCents, label: "budget" });
      if (state.constraints.servings !== undefined) facts.push({ kind: "count", ref: "session.servings", value: state.constraints.servings });
      const focus = state.referents.focusProductId;
      return {
        ok: true,
        asOf: ctx.asOf,
        source: "session",
        data: { constraints: state.constraints, goal: state.goal, focusProductId: focus ?? null, summary: state.summary },
        facts,
        productIds: focus ? [focus] : [],
        offerIds: [],
      };
    },
  };
}
