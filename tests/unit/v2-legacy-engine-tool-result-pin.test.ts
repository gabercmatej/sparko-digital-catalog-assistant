/**
 * L-R6-4: the legacy search_products tool OUTPUT pin, measured at the ENGINE level (v2-legacy-search-output-pin tests the
 * tool directly; v2-core-legacy-snapshot only the first model request). createV2Engine (legacy) with a fake client that
 * asks for search_products, then captures the tool_result the second model call receives: no match_quality,
 * unsatisfied_terms or match.confident / weak_terms / relation. If a refactor rebuilds the ToolContext and drops the
 * legacy marker, the S7 shape would reach the legacy model and this fails. Deterministic: no network, no LLM.
 */
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";

const NOW = new Date("2026-10-28T10:00:00+01:00");

const msg = (content: unknown[], stop: string): Anthropic.Message =>
  ({ id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }) as unknown as Anthropic.Message;

function scripted(query: string, seen: Anthropic.MessageStreamParams[]): ModelClient {
  return {
    messages: {
      stream(params: Anthropic.MessageStreamParams) {
        seen.push(structuredClone(params));
        const reply =
          seen.length === 1
            ? msg([{ type: "tool_use", id: "tu1", name: "search_products", input: { query, limit: 10 } }], "tool_use")
            : msg([{ type: "text", text: "Našel sem nekaj izdelkov.", citations: null }], "end_turn");
        return { [Symbol.asyncIterator]: async function* () {}, finalMessage: async () => reply, abort: () => {} } as unknown as ModelStream;
      },
    } as unknown as ModelClient["messages"],
  };
}

function toolResultOf(params: Anthropic.MessageStreamParams): Record<string, unknown> {
  for (const m of params.messages)
    if (Array.isArray(m.content))
      for (const b of m.content as { type: string; tool_use_id?: string; content?: unknown }[])
        if (b.type === "tool_result" && b.tool_use_id === "tu1") {
          const text = typeof b.content === "string" ? b.content : (b.content as { type: string; text: string }[]).map((c) => c.text).join("");
          return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
        }
  throw new Error("no search_products tool_result in the second model request");
}

describe("L-R6-4 legacy engine: search_products tool_result keeps the 41f5bd0 shape", () => {
  for (const query of ["mleko", "vino", "čokolada"]) {
    it(query, async () => {
      const seen: Anthropic.MessageStreamParams[] = [];
      const engine = createV2Engine({ client: scripted(query, seen), sessionStore: new InMemorySessionStore(), log: () => {} });
      for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t1", text: `Imate ${query}?`, history: [], spPlus: false, savedProductIds: [], now: NOW })) void ev;
      expect(seen.length).toBeGreaterThanOrEqual(2);
      const envelope = toolResultOf(seen[1]);
      expect(envelope.ok).toBe(true);
      const data = envelope.data as { results: { match?: Record<string, unknown> }[] };
      const flat = JSON.stringify(data);
      expect(flat).not.toContain('"match_quality"');
      expect(flat).not.toContain('"unsatisfied_terms"');
      expect(flat).not.toContain('"confident"');
      expect(flat).not.toContain('"weak_terms"');
      expect(flat).not.toContain('"relation"');
      // the result is a real search answer, not an error stub
      expect(data.results.length).toBeGreaterThan(0);
      expect(data.results.some((r) => r.match && "score" in r.match)).toBe(true);
    });
  }
});
