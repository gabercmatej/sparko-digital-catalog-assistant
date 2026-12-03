/**
 * Optional LLM judge (--judge). Rates the assistant's answer 1-5 for naturalness, helpfulness and Slovenian.
 * Uses @anthropic-ai/sdk with structured output; no temperature / top_p / top_k and no assistant prefill
 * (rejected by current models). Cost is read from `usage` and charged to the shared budget.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { EvalCase, JudgeScore, TurnResult } from "./lib/types";
import { costUsd } from "./score";

/** Haiku 5.5 per the V4 plan: naturalness is reported separately and never gates pass/fail. */
export const DEFAULT_JUDGE_MODEL = "claude-haiku-5-5";

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["naturalness", "helpfulness", "slovenian", "comment"],
  properties: {
    naturalness: { type: "integer", description: "1-5" },
    helpfulness: { type: "integer", description: "1-5" },
    slovenian: { type: "integer", description: "1-5" },
    comment: { type: "string", description: "One short sentence naming the main weakness, or 'ok'." },
  },
} as const;

const SYSTEM = `You are a strict evaluator of a Slovenian shopping assistant for the SPAR supermarket catalog.
Rate ONE assistant answer on three axes from 1 to 5. Be harsh: 5 is rare, 3 is acceptable, 1 is unusable.

naturalness: reads like a short, friendly, human shop assistant. Penalize robotic templates, repetition, filler, over-long text, unnatural phrasing.
helpfulness: answers exactly what was asked using the shown products (cards are displayed next to the text), asks a clarifying question only when truly ambiguous, says plainly when something is not in the catalog, does not push irrelevant products, follows the case rubric.
slovenian: correct grammar, cases, gender and diacritics (č š ž), natural word choice; penalize anglicisms and machine-translated phrasing. Wrong or missing diacritics cap this at 3.

Do not reward length. Do not judge numbers; they are verified separately. Return only the JSON object.`;

export type JudgeResult = { score: JudgeScore; costUsd: number };

export async function judgeTurn(
  client: Anthropic,
  model: string,
  c: EvalCase,
  turn: number,
  tr: TurnResult,
): Promise<JudgeResult> {
  const history = c.turns
    .slice(0, turn)
    .map((t) => `Uporabnik: ${t.user}`)
    .join("\n");
  const blocks = tr.blocks.map((b) => `${b.type}${b.offerIds ? ` (${b.offerIds.length} offers)` : ""}`).join(", ") || "none";
  const user = [
    history ? `Earlier user turns:\n${history}\n` : "",
    `Current user message: ${c.turns[turn].user}`,
    `Case rubric: ${c.turns[turn].check.rubric}`,
    `Assistant answer text: ${tr.text}`,
    `UI blocks shown with the answer: ${blocks}`,
  ]
    .filter(Boolean)
    .join("\n");

  const res = await client.messages.create({
    model,
    max_tokens: 700,
    system: SYSTEM,
    messages: [{ role: "user", content: user }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
  });
  if (res.stop_reason === "refusal") throw new Error("judge refused");
  if (res.stop_reason === "max_tokens") throw new Error("judge hit max_tokens");
  const textBlock = res.content.find((b): b is Anthropic.TextBlock => b.type === "text");
  if (!textBlock) throw new Error("judge returned no text");
  const parsed = JSON.parse(textBlock.text) as JudgeScore;
  const clamp = (n: number) => Math.min(5, Math.max(1, Math.round(Number(n) || 1)));
  const score: JudgeScore = { naturalness: clamp(parsed.naturalness), helpfulness: clamp(parsed.helpfulness), slovenian: clamp(parsed.slovenian), comment: String(parsed.comment ?? "").slice(0, 300) };
  const u = res.usage;
  const cost = costUsd(model, {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  });
  return { score, costUsd: cost };
}
