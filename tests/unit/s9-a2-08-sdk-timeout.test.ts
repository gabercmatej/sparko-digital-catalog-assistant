import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BUDGET, SDK_TIMEOUT_MARGIN_MS, sdkTimeoutMs } from "@/lib/assistant/v2/config";
import type { EngineEvent } from "@/lib/assistant/v2/contracts";
import { createV2Engine } from "@/lib/assistant/v2/engine";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { TURN_LOCK_SECONDS } from "@/lib/assistant/ratelimit";
import { maxDuration } from "@/app/api/chat/v2/route";

// S9 A2-08: the legacy engine's SDK timeout is derived from the turn deadline. Zero USD: the SDK class is replaced by
// a fake that records its constructor options and fails every call offline; the key is a dummy.

const captured = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>>, calls: 0 }));
vi.mock("@anthropic-ai/sdk", async (orig) => {
  const mod = await orig<typeof import("@anthropic-ai/sdk")>();
  class FakeAnthropic {
    messages: unknown;
    constructor(o: Record<string, unknown>) {
      captured.opts.push(o);
      this.messages = {
        stream: () => {
          captured.calls++;
          throw new mod.APIConnectionError({ message: "offline test" });
        },
        create: () => {
          captured.calls++;
          throw new mod.APIConnectionError({ message: "offline test" });
        },
      };
    }
  }
  return { ...mod, default: FakeAnthropic };
});

afterEach(() => {
  vi.unstubAllEnvs();
  captured.opts.length = 0;
  captured.calls = 0;
});

const IDLE_MS = (() => {
  const src = fs.readFileSync(path.join(process.cwd(), "src/components/chat/v2/chatV2.ts"), "utf8");
  const m = /const IDLE_TIMEOUT_MS = ([\d_]+);/.exec(src);
  return m ? Number(m[1].replace(/_/g, "")) : NaN;
})();

describe("S9 A2-08 sdkTimeoutMs", () => {
  it("is the turn deadline plus a positive margin", () => {
    expect(SDK_TIMEOUT_MARGIN_MS).toBeGreaterThan(0);
    expect(sdkTimeoutMs()).toBe(DEFAULT_BUDGET.deadlineMs + SDK_TIMEOUT_MARGIN_MS);
    expect(sdkTimeoutMs()).toBeGreaterThanOrEqual(DEFAULT_BUDGET.deadlineMs);
    expect(sdkTimeoutMs({ deadlineMs: 7_000 })).toBe(7_000 + SDK_TIMEOUT_MARGIN_MS);
  });
  it("keeps the documented order: tool < deadline <= SDK < client idle < route maxDuration < turn lock", () => {
    expect(Number.isFinite(IDLE_MS)).toBe(true);
    expect(DEFAULT_BUDGET.toolTimeoutMs).toBeLessThan(DEFAULT_BUDGET.deadlineMs);
    expect(DEFAULT_BUDGET.deadlineMs).toBeLessThanOrEqual(sdkTimeoutMs());
    expect(sdkTimeoutMs()).toBeLessThan(IDLE_MS);
    expect(IDLE_MS).toBeLessThan(maxDuration * 1000);
    expect(maxDuration).toBeLessThan(TURN_LOCK_SECONDS);
  });
});

describe("S9 A2-08 legacy engine builds the SDK client with the derived timeout", () => {
  it("default budget: timeout = sdkTimeoutMs(DEFAULT_BUDGET), no retries", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-dummy-not-a-key");
    const engine = createV2Engine({ sessionStore: new InMemorySessionStore(), log: () => {} });
    const events: EngineEvent[] = [];
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t1", text: "Kaj je v akciji za mleko?", history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00Z") })) events.push(ev);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(captured.opts.length).toBeGreaterThan(0);
    for (const o of captured.opts) {
      expect(o.timeout).toBe(sdkTimeoutMs(DEFAULT_BUDGET));
      expect(o.maxRetries).toBe(0);
    }
  });
  it("a custom budget deadline moves the SDK timeout with it", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-dummy-not-a-key");
    const engine = createV2Engine({ sessionStore: new InMemorySessionStore(), log: () => {}, budget: { deadlineMs: 9_000 } });
    for await (const ev of engine.run({ userId: "u", conversationId: "c", turnId: "t2", text: "Kaj je v akciji za mleko?", history: [], spPlus: true, savedProductIds: [], now: new Date("2026-10-30T10:00:00Z") })) void ev;
    expect(captured.opts.length).toBeGreaterThan(0);
    for (const o of captured.opts) expect(o.timeout).toBe(9_000 + SDK_TIMEOUT_MARGIN_MS);
  });
});
