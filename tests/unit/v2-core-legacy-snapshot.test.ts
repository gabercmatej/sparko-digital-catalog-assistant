/**
 * S7 C1: with CHAT_V2_PIPELINE unset (legacy), the REQUEST the model receives on its first call is byte-identical to the
 * live release 41f5bd0: system prompt, tool schemas (names, descriptions, input schemas) and tool_choice, for 3 texts.
 * The fixture was produced by running this same file on a checkout of 41f5bd0 with SPARKO_WRITE_SNAPSHOT=1; normal runs
 * only compare. Also pins the pipeline flag (default legacy).
 * What this does NOT pin: tool OUTPUT (what search_products returns to the model; see
 * v2-legacy-search-output-pin.test.ts), later turns of the loop, the fallback text, or the search engine behind the
 * tools. The full list of legacy differences from 41f5bd0 is in handover/s7/recovery/R1-legacy-contract.md.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type { ChatEngine } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import type { ModelClient, ModelStream } from "@/lib/assistant/v2/orchestrator";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";

const FIXTURE = join(__dirname, "..", "fixtures", "legacy-41f5bd0-model-surface.json");
const NOW = new Date("2026-10-30T10:00:00+01:00");
const TEXTS = ["Kateri sir bi priporočil za testenine?", "Koliko stane mleko?", "Kaj je dobro za zajtrk?"];

function capture(seen: Anthropic.MessageStreamParams[]): ModelClient {
  return {
    messages: {
      stream(params: Anthropic.MessageStreamParams) {
        seen.push(structuredClone(params));
        const message = { id: "m", type: "message", role: "assistant", model: "fake", content: [], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as Anthropic.Message;
        const stream: ModelStream = { [Symbol.asyncIterator]: async function* () {}, finalMessage: async () => message, abort: () => {} } as unknown as ModelStream;
        return stream;
      },
    } as unknown as ModelClient["messages"],
  };
}

async function surface(make: (client: ModelClient) => ChatEngine) {
  const out: { text: string; system: unknown; tools: unknown; tool_choice: unknown }[] = [];
  for (const text of TEXTS) {
    const seen: Anthropic.MessageStreamParams[] = [];
    const engine = make(capture(seen));
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t1", text, history: [], spPlus: true, savedProductIds: [], now: NOW })) void ev;
    const first = seen[0];
    if (first) out.push({ text, system: first.system, tools: first.tools, tool_choice: first.tool_choice ?? null });
  }
  return out;
}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

describe("C1 legacy model REQUEST (prompt, tool schemas, tool_choice) is byte-identical to 41f5bd0", () => {
  it("system prompt + tool schemas match the 41f5bd0 fixture", async () => {
    const got = await surface((client) => createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: () => {} }));
    expect(got.length).toBeGreaterThan(0);
    if (process.env.SPARKO_WRITE_SNAPSHOT === "1") {
      writeFileSync(FIXTURE, JSON.stringify({ source: "41f5bd0", sha: sha(got), surface: got }, null, 1) + "\n");
      return;
    }
    expect(existsSync(FIXTURE), "fixture missing").toBe(true);
    const want = JSON.parse(readFileSync(FIXTURE, "utf8")) as { source: string; sha: string; surface: typeof got };
    expect(want.source).toBe("41f5bd0");
    expect(got).toEqual(want.surface);
    expect(sha(got)).toBe(want.sha);
  });

  it("R2 match-signal guidance is sent on the core surface only", async () => {
    const { createCatalogTools } = await import("@/lib/assistant/v2/tools");
    const { coreApiTools } = await import("@/lib/assistant/v2/core/engine");
    const search = createCatalogTools().find((t) => t.name === "search_products")!;
    expect(search.description).not.toContain("match_quality");
    expect(search.coreDescription).toContain("match_quality");
    const core = coreApiTools([search])[0];
    expect(core.description).toBe(search.coreDescription);
  });
});

describe("pipeline flag", () => {
  it("defaults to legacy; only an explicit core selects the core engine", async () => {
    const { chatPipeline, createChatEngine } = await import("@/lib/assistant/v2/pipeline");
    expect(chatPipeline({})).toBe("legacy");
    expect(chatPipeline({ CHAT_V2_PIPELINE: "" })).toBe("legacy");
    expect(chatPipeline({ CHAT_V2_PIPELINE: "kore" })).toBe("legacy");
    expect(chatPipeline({ CHAT_V2_PIPELINE: " Core " })).toBe("core");
    // the legacy branch hands the model exactly the same surface as createV2Engine
    const viaFlag = await surface((client) => createChatEngine({ client, sessionStore: new InMemorySessionStore(), log: () => {} }, {}));
    const direct = await surface((client) => createV2Engine({ client, sessionStore: new InMemorySessionStore(), log: () => {} }));
    expect(sha(viaFlag)).toBe(sha(direct));
    const core = await surface((client) => createChatEngine({ client, sessionStore: new InMemorySessionStore(), log: () => {} }, { CHAT_V2_PIPELINE: "core" }));
    expect(sha(core)).not.toBe(sha(direct));
  });
});
