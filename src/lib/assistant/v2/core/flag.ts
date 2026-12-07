/**
 * S7: server flag CHAT_V2_PIPELINE = legacy | core (default legacy). Pure: the route passes its env; anything other
 * than "core" (unset, empty, typo) is the frozen legacy pipeline.
 */
export type ChatPipeline = "legacy" | "core";

export function chatPipeline(env: Record<string, string | undefined> = process.env): ChatPipeline {
  return (env.CHAT_V2_PIPELINE ?? "").trim().toLowerCase() === "core" ? "core" : "legacy";
}
