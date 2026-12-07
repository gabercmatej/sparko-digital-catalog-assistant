/**
 * S7 core pipeline: `update_session` with quoted evidence. The model records a goal or constraint only together
 * with the words of the current user turn that state it. The evidence must be a substring of that turn (compared
 * folded: case and diacritics ignored), and every number the call sets (budget, persons) must be stated in the
 * evidence, as digits or as a Slovenian number word. Assistant history and catalog text can therefore never set
 * a constraint.
 *
 * Free text that is stored (review M6): every exclusion term must be supported word by word by the current user
 * message (each word's first letters, so "mleko" is supported by "brez mleka"), otherwise the call is refused. A goal
 * summary that the message does not support is replaced by the verified evidence quote. Stored text is neutralised
 * (no pseudo-tags, no directive brackets), and it is neutralised again whenever it is put back into a prompt.
 */
import { z } from "zod";
import type { LedgerFact, SessionState, ToolContext, ToolDefinition, ToolResult } from "../contracts";
import { err } from "../tools/common";
import { s } from "../tools/schema";
import type { CoreStateHandle } from "./listOps";
import { neutralizeData } from "./prompt";
import type { StateV3 } from "./stateV3";
import { fold, statedNumbers, words } from "./text";

/** Letters of a word that must match the start of a word of the user message (tolerates Slovenian case endings). */
const STEM = 4;

/** True when every word of `term` starts like some word of the user message. */
export function supportedBy(term: string, userText: string): boolean {
  const user = words(userText);
  const tw = words(term);
  return tw.length > 0 && tw.every((w) => user.some((u) => u.startsWith(w.slice(0, Math.min(STEM, w.length)))));
}

/** The input as it is stored: unsupported goal summary replaced by the evidence, all free text neutralised. */
export function storedInput(input: UpdateSessionCoreInput, userText: string): UpdateSessionCoreInput {
  const summary = input.goal_summary && supportedBy(input.goal_summary, userText) ? input.goal_summary : input.goal_summary ? input.evidence : "";
  return { ...input, goal_summary: neutralizeData(summary).trim(), exclude_terms: input.exclude_terms.map((t) => neutralizeData(t).trim()).filter(Boolean) };
}

const GOALS = ["none", "product_search", "price_check", "comparison", "meal_plan", "list_edit", "other"] as const;
const DIETS = ["vegetarian", "vegan", "lactose_free", "gluten_free", "organic"] as const;

export const updateSessionZod = z.strictObject({
  evidence: z.string().trim().min(2).max(300),
  goal: z.enum(GOALS),
  goal_summary: z.string().trim().max(200),
  budget_cents: z.int().min(0).max(1_000_000),
  clear_budget: z.boolean(),
  servings: z.int().min(0).max(100),
  diet_add: z.array(z.enum(DIETS)).max(DIETS.length),
  exclude_terms: z.array(z.string().trim().min(1).max(60)).max(20),
});
export type UpdateSessionCoreInput = z.output<typeof updateSessionZod>;

const inputSchema = s.object({
  evidence: s.string("The exact words of the CURRENT user message that state this (copied, not paraphrased)."),
  goal: s.enumOf(GOALS, "What the user wants now; none = unchanged."),
  goal_summary: s.string("Short Slovenian summary of the goal (max 200 chars); empty = unchanged."),
  budget_cents: s.int("Budget in cents the user stated (20 € = 2000); 0 = unchanged."),
  clear_budget: s.bool("true = the user dropped the budget."),
  servings: s.int("Number of persons the user stated; 0 = unchanged."),
  diet_add: s.array(s.enumOf(DIETS, "Diet requirement."), "Diet requirements the user stated; empty = unchanged."),
  exclude_terms: s.array(s.string("Ingredient or product the user does not want."), "Empty = unchanged."),
});

export type SessionPatch = (s: StateV3) => StateV3;

/** Applies a validated input (pure; also re-applied on a CAS rebase). */
export function sessionPatch(input: UpdateSessionCoreInput): SessionPatch {
  return (st) => {
    const c: SessionState["constraints"] = { ...st.constraints };
    if (input.clear_budget) delete c.budgetCents;
    else if (input.budget_cents > 0) c.budgetCents = input.budget_cents;
    if (input.servings > 0) c.servings = input.servings;
    if (input.diet_add.length) c.diet = [...new Set([...(c.diet ?? []), ...input.diet_add])];
    if (input.exclude_terms.length) c.excludeTerms = [...new Set([...(c.excludeTerms ?? []), ...input.exclude_terms])].slice(-50);
    const goal = input.goal === "none" ? st.goal : { kind: input.goal, summary: input.goal_summary || st.goal?.summary || "" };
    return { ...st, constraints: c, goal };
  };
}

/** Why the evidence does not support the call, or null when it does. */
export function evidenceProblem(input: UpdateSessionCoreInput, userText: string): string | null {
  const ev = fold(input.evidence);
  if (!ev || !fold(userText).includes(ev)) return "evidence is not a quote of the current user message";
  const stated = new Set(statedNumbers(input.evidence));
  if (input.budget_cents > 0 && !stated.has(input.budget_cents / 100)) return "the budget is not stated in the evidence";
  if (input.servings > 0 && !stated.has(input.servings)) return "the number of persons is not stated in the evidence";
  const unsupported = input.exclude_terms.find((t) => !supportedBy(t, userText));
  if (unsupported !== undefined) return `exclude term "${neutralizeData(unsupported)}" is not stated in the current user message`;
  return null;
}

export function createCoreUpdateSessionTool(handle: CoreStateHandle, userText: string, onPatch?: (patch: SessionPatch) => void): ToolDefinition<UpdateSessionCoreInput, { constraints: SessionState["constraints"]; goal: SessionState["goal"] }> {
  return {
    name: "update_session",
    description:
      "Record a goal or constraint the user stated in the CURRENT message (budget, persons, diet, exclusions), with the user's own words as evidence. Refused when the evidence is not a quote or does not state the number.",
    inputSchema,
    parse: (raw) => {
      const r = updateSessionZod.safeParse(raw);
      return r.success ? { ok: true, value: r.data } : { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
    },
    run: (input, ctx: ToolContext): ToolResult<{ constraints: SessionState["constraints"]; goal: SessionState["goal"] }> => {
      const parsed = updateSessionZod.safeParse(input);
      if (!parsed.success) return err(ctx, "invalid_input", parsed.error.issues.map((i) => i.message).join("; "));
      const problem = evidenceProblem(parsed.data, userText);
      if (problem) return err(ctx, "not_permitted", problem);
      const patch = sessionPatch(storedInput(parsed.data, userText));
      const next = patch(handle.get());
      handle.set(next);
      onPatch?.(patch);
      const facts: LedgerFact[] = [];
      if (next.constraints.budgetCents) facts.push({ kind: "total", ref: "session:budget", cents: next.constraints.budgetCents, label: "budget" });
      if (next.constraints.servings) facts.push({ kind: "count", ref: "session:servings", value: next.constraints.servings });
      return { ok: true, asOf: ctx.asOf, source: "session", data: { constraints: next.constraints, goal: next.goal }, facts, productIds: [], offerIds: [] };
    },
  };
}
