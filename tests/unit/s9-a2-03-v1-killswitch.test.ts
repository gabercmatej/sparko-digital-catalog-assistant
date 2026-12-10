import { afterEach, describe, expect, it, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { providerFromEnv, v1LiveEnabled } from "@/lib/assistant/anthropic";
import { handleChat } from "@/lib/assistant/orchestrate";
import type { ChatRequest, ChatResponse } from "@/lib/types";

// S9 A2-03: the V1 live-AI kill switch. Default (unset) keeps today's behaviour; thrown = no provider = no paid call.
// Zero USD: the key below is a dummy, and every SDK / network path is stubbed to fail loudly if reached.

vi.mock("@/lib/auth/server", async () => {
  const origin = await vi.importActual<typeof import("@/lib/auth/origin")>("@/lib/auth/origin");
  const session = { account: { id: "acc-a203", username: "t", role: "reviewer" } };
  return {
    ...origin,
    getSessionState: async () => session,
    storeUnavailableResponse: () => Response.json({ ok: false }, { status: 503 }),
  };
});

const DUMMY = "sk-ant-dummy-not-a-key";

function req(text: string): ChatRequest {
  return { conversationId: "conv-a203", messages: [{ role: "user", text }], savedProductIds: [], spPlus: "unset" };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("S9 A2-03 v1LiveEnabled", () => {
  it("is ON by default and for any value other than an explicit off", () => {
    expect(v1LiveEnabled({})).toBe(true);
    for (const v of ["", "  ", "on", "1", "true", "yes", "live", "garbage"]) expect(v1LiveEnabled({ CHAT_V1_LIVE: v })).toBe(true);
  });
  it("is OFF for off / 0 / false / no in any case, with whitespace", () => {
    for (const v of ["off", "OFF", " Off ", "0", "false", "FALSE", "no", "No"]) expect(v1LiveEnabled({ CHAT_V1_LIVE: v })).toBe(false);
  });
});

describe("S9 A2-03 providerFromEnv", () => {
  it("unset switch + key: a provider is built exactly as before (no call made)", () => {
    expect(providerFromEnv({ ANTHROPIC_API_KEY: DUMMY })).not.toBeNull();
    expect(providerFromEnv({ ANTHROPIC_API_KEY: DUMMY, CHAT_V1_LIVE: "on" })).not.toBeNull();
    expect(providerFromEnv({})).toBeNull();
  });
  it("thrown switch + key: no provider", () => {
    expect(providerFromEnv({ ANTHROPIC_API_KEY: DUMMY, CHAT_V1_LIVE: "off" })).toBeNull();
    expect(providerFromEnv({ ANTHROPIC_API_KEY: DUMMY, CHAT_V1_LIVE: "0" })).toBeNull();
  });
  it("thrown switch: handleChat answers deterministically (fallback no_provider), quota untouched", async () => {
    const liveQuota = vi.fn(async () => ({ allowed: true as const }));
    const events: string[] = [];
    const out = await handleChat(req("Koliko stane zaseka?"), {
      provider: providerFromEnv({ ANTHROPIC_API_KEY: DUMMY, CHAT_V1_LIVE: "off" }),
      liveQuota,
      onEvent: (e) => events.push(e.type === "fallback" ? `fallback:${e.category}` : e.type),
    });
    expect(out.status).toBe(200);
    const body = out.body as ChatResponse;
    expect(body.mode).toBe("fallback");
    expect(events).toContain("fallback:no_provider");
    expect(liveQuota).not.toHaveBeenCalled();
  });
});

describe("S9 A2-03 route", () => {
  it("POST /api/chat with the switch thrown and a key present never reaches the SDK or the network", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", DUMMY);
    vi.stubEnv("CHAT_V1_LIVE", "off");
    const sdk = vi.spyOn(Anthropic.Messages.prototype, "create").mockImplementation(() => {
      throw new Error("paid call attempted");
    });
    const net = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("network attempted");
    });
    const { POST } = await import("@/app/api/chat/route");
    const res = await POST(
      new Request("http://x/api/chat", {
        method: "POST",
        body: JSON.stringify(req("Koliko stane zaseka?")),
        headers: { origin: "http://x", host: "x", "x-forwarded-for": "10.0.0.203" },
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as ChatResponse;
    expect(json.conversationId).toBe("conv-a203");
    expect(json.mode).toBe("fallback");
    expect(sdk).not.toHaveBeenCalled();
    expect(net).not.toHaveBeenCalled();
  });
});
