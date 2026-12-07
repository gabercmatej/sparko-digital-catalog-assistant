/**
 * Client side of the Chat V2 switch (src/components/chat/v2/chatV2.ts): the engine comes only from the server probe,
 * V1 /api/chat takes the turn when V2 fails before its first token, and the archive marker from `done` is stored.
 * fetch is stubbed; no network, no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetChatEngineForTests,
  applyStoreActions,
  archiveMarkerOf,
  CORE_INTERRUPTED_TEXT,
  ENGINE_PROBE_WAIT_MS,
  engineMarkerOf,
  getChatEngine,
  isFinalProbeStatus,
  readProbe,
  resolveEngine,
  retryChatMessage,
  retryMessageV2,
  sendChatFromHome,
  sendChatMessage,
  sendMessageV2,
  turnProductIds,
} from "@/components/chat/v2/chatV2";
import { __resetForTests, getConversation, getState, saveProduct } from "@/lib/store/store";
import type { Message } from "@/lib/types";

const sse = (...events: unknown[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
const v1Ok = (text = "Odgovor V1.") => Response.json({ conversationId: "x", message: { text, blocks: [], contextProductIds: [] }, actions: [], mode: "fallback" });

const fetchMock = vi.fn();
const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

/** Wait until the answer is no longer pending, then let the stream / fallback finish (in-flight cleared). */
async function settle(cid: string) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 200; i++) {
    await tick();
    if (getConversation(cid)?.messages.at(-1)?.status !== "pending") {
      for (let j = 0; j < 10; j++) await tick();
      return;
    }
  }
  throw new Error("turn did not settle");
}

const assistant = (cid: string): Message => getConversation(cid)!.messages.at(-1)!;

beforeEach(() => {
  __resetForTests();
  __resetChatEngineForTests();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("readProbe", () => {
  it("is V2 only for a 200 JSON engine=v2", async () => {
    expect(await readProbe(Response.json({ engine: "v2", enabled: true }))).toBe(true);
    expect(await readProbe(Response.json({ engine: "v1", enabled: false }))).toBe(false);
    expect(await readProbe(Response.json({ enabled: true }))).toBe(false);
    const notFound = new Response("not found", { status: 404 });
    expect(await readProbe(notFound)).toBe(false);
    expect(notFound.bodyUsed).toBe(true); // drained, so the browser request completes

    expect(await readProbe(Response.json({ engine: "v2" }, { status: 401 }))).toBe(false);
    expect(await readProbe(new Response("<html>", { status: 200 }))).toBe(false);
    expect(await readProbe(Response.json(null))).toBe(false);
  });
});

describe("V2 -> V1 fallback before the first token", () => {
  it("V2 404 (account not eligible / V2 off) re-runs the turn on V1 /api/chat", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 })).mockResolvedValueOnce(v1Ok());
    expect(sendMessageV2("Kaj je v akciji?")).toBe(true);
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat"]);
    const v1Body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(v1Body.messages.at(-1)).toEqual({ role: "user", text: "Kaj je v akciji?" });
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Odgovor V1.", mode: "fallback" });
    expect(getConversation(cid)!.messages).toHaveLength(2);
  });

  it("network error and 5xx before any text fall back too", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(v1Ok("A"));
    sendMessageV2("Prvo");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(assistant(cid).text).toBe("A");

    fetchMock.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 500 })).mockResolvedValueOnce(v1Ok("B"));
    sendMessageV2("Drugo");
    await settle(cid);
    expect(assistant(cid).text).toBe("B");
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat", "/api/chat/v2", "/api/chat"]);
  });

  it("a pre-token stream error event (provider failure) hands the turn to V1", async () => {
    fetchMock.mockResolvedValueOnce(sse({ type: "status", text: "Iščem" }, { type: "error", code: "server_error", message: "x" })).mockResolvedValueOnce(v1Ok("Iz V1."));
    sendMessageV2("Mleko");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat"]);
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Iz V1." });
  });

  it("a stream that ends without done or text falls back", async () => {
    fetchMock.mockResolvedValueOnce(sse({ type: "status", text: "Iščem" })).mockResolvedValueOnce(v1Ok("V1"));
    sendMessageV2("Kruh");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(assistant(cid).text).toBe("V1");
  });

  it("rate limit and bad request are shown, not re-run on V1", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Preveč", code: "rate_limited" }, { status: 429 }));
    sendMessageV2("Hitro");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2"]);
    expect(assistant(cid).status).toBe("error");

    fetchMock.mockResolvedValueOnce(Response.json({ error: "Napaka", code: "bad_request" }, { status: 400 }));
    expect(retryMessageV2(cid, assistant(cid).id)).toBe(true);
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat/v2"]);
    expect(assistant(cid).status).toBe("error");
  });

  it("after the first token V2 keeps the turn: released text stays, no V1 call", async () => {
    fetchMock.mockResolvedValueOnce(sse({ type: "text_delta", text: "Skuta stane 1,29 €." }, { type: "error", code: "server_error", message: "x" }));
    sendMessageV2("Skuta");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2"]);
    expect(assistant(cid).status).toBe("ok");
    expect(assistant(cid).text.startsWith("Skuta stane 1,29 €.")).toBe(true);
  });

  it("V1 failing after the hand-off ends as a normal retryable error", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 404 })).mockResolvedValueOnce(Response.json({ error: "x" }, { status: 500 }));
    sendMessageV2("Jajca");
    const cid = getState().activeConversationId!;
    await settle(cid);
    const a = assistant(cid);
    expect(a.status).toBe("error");
    expect(a.retryOf).toBe(getConversation(cid)!.messages[0].id);
  });
});

describe("core pipeline turns are never handed to V1 (review H1e)", () => {
  const coreSse = (...events: unknown[]) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "X-Sparko-Pipeline": "core" },
    });

  it("an accepted core stream that breaks before any text is reported honestly, not re-run on V1; retry reuses the turn id", async () => {
    fetchMock.mockResolvedValueOnce(coreSse({ type: "status", text: "Urejam seznam …" }));
    sendMessageV2("Dodaj mleko na seznam");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2"]);
    const a = assistant(cid);
    expect(a).toMatchObject({ status: "error", text: CORE_INTERRUPTED_TEXT });
    const userId = getConversation(cid)!.messages[0].id;
    expect(a.retryOf).toBe(userId);
    const firstTurnId = JSON.parse(fetchMock.mock.calls[0][1].body as string).turnId;

    fetchMock.mockResolvedValueOnce(coreSse({ type: "text_delta", text: "Mleko je na seznamu." }, { type: "done", mode: "catalog", contextProductIds: [] }));
    expect(retryMessageV2(cid, a.id)).toBe(true);
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat/v2"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string).turnId).toBe(firstTurnId);
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Mleko je na seznamu." });
  });

  it("a core server_error event before text is shown as an error, no V1 call", async () => {
    fetchMock.mockResolvedValueOnce(coreSse({ type: "status", text: "Iščem" }, { type: "error", code: "server_error", message: "x" }));
    sendMessageV2("Mleko");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2"]);
    expect(assistant(cid).status).toBe("error");
  });

  it("a core stream broken after the first token keeps the text and adds the interruption line", async () => {
    fetchMock.mockResolvedValueOnce(coreSse({ type: "text_delta", text: "Iščem mleko." }));
    sendMessageV2("Mleko");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2"]);
    expect(assistant(cid).text).toBe(`Iščem mleko.\n\n${CORE_INTERRUPTED_TEXT}`);
  });

  it("without the core header the legacy V1 hand-off is unchanged", async () => {
    fetchMock.mockResolvedValueOnce(sse({ type: "status", text: "Iščem" })).mockResolvedValueOnce(v1Ok("V1"));
    sendMessageV2("Kruh");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat"]);
    expect(assistant(cid).text).toBe("V1");
  });
});

describe("archive marker from done", () => {
  it("stores catalogMode=archive with the window and exposes it via archiveMarkerOf", async () => {
    fetchMock.mockResolvedValueOnce(
      sse(
        { type: "text_delta", text: "Ti katalogi so potekli." },
        { type: "done", mode: "live", contextProductIds: [], catalogMode: "archive", archive: { validFrom: "2026-10-28", validTo: "2026-11-10", catalogIds: ["c1"] } },
      ),
    );
    sendMessageV2("Akcije?");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(archiveMarkerOf(assistant(cid))).toEqual({ catalogMode: "archive", archive: { validFrom: "2026-10-28", validTo: "2026-11-10" } });
  });

  it("current mode, missing fields and junk give no marker; a bad window keeps the marker without dates", async () => {
    fetchMock.mockResolvedValueOnce(sse({ type: "text_delta", text: "Zdaj." }, { type: "done", mode: "live", contextProductIds: [], catalogMode: "current" }));
    sendMessageV2("Danes?");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(archiveMarkerOf(assistant(cid))).toBeNull();

    const base: Message = { id: "a", role: "assistant", createdAt: 1, text: "", status: "ok" };
    expect(archiveMarkerOf(base)).toBeNull();
    expect(archiveMarkerOf({ ...base, catalogMode: "ARCHIVE" } as Message)).toBeNull();
    expect(archiveMarkerOf({ ...base, catalogMode: "archive", archive: { validFrom: "<b>", validTo: 3 } } as unknown as Message)).toEqual({ catalogMode: "archive", archive: undefined });
  });
});

describe("save / remove directives are gated to this turn (F-9)", () => {
  const SHOWN = "sopek-nageljnov-4426"; // offer-sopek-nageljnov-4426 in the products block
  const CONTEXT = "vino-refosk-vinakoper-4426"; // only in contextProductIds
  const OTHER = "nagrobni-aranzma-4426"; // neither shown nor discussed this turn
  const saved = () => getState().saved.map((i) => i.productId).sort();

  it("turnProductIds = products of the displayed blocks + context ids", () => {
    const ids = turnProductIds([{ type: "products", offerIds: ["offer-sopek-nageljnov-4426", "no-such-offer"] } as never], [CONTEXT, 7]);
    expect([...ids].sort()).toEqual([CONTEXT, SHOWN].sort());
  });

  it("a streamed save for a product not shown or discussed this turn does not touch Moj katalog", async () => {
    fetchMock.mockResolvedValueOnce(
      sse(
        { type: "text_delta", text: "Shranim." },
        { type: "block", block: { type: "products", offerIds: ["offer-sopek-nageljnov-4426"] } },
        { type: "action", action: { type: "save", productId: OTHER } },
        { type: "action", action: { type: "save", productId: SHOWN } },
        { type: "action", action: { type: "save", productId: CONTEXT } },
        { type: "done", mode: "live", contextProductIds: [CONTEXT] },
      ),
    );
    sendMessageV2("Shrani");
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(saved()).toEqual([CONTEXT, SHOWN].sort());
    expect(assistant(cid).text).toContain("ni bil dodan v Moj katalog");
  });

  it("remove applies only to a product that is actually saved", () => {
    saveProduct(SHOWN, { toast: false });
    const lines = applyStoreActions(
      [
        { type: "remove", productId: OTHER },
        { type: "remove", productId: SHOWN },
      ],
      new Set(),
    );
    expect(saved()).toEqual([]);
    expect(lines).toHaveLength(2);
    // An unsaved id gives the existing "not removed" line and no store change.
    expect(lines[0]).not.toBe(lines[1]);
  });
});

describe("init race: one send wrapper, engine probe cached per page load", () => {
  const probeV2 = () => Response.json({ engine: "v2", enabled: true });
  const v2Answer = (text = "Odgovor V2.") => sse({ type: "text_delta", text }, { type: "done", mode: "live", contextProductIds: [] });
  /** A probe the test answers later (a slow connection). */
  function deferredProbe() {
    let answer!: (r: Response) => void;
    const promise = new Promise<Response>((r) => (answer = r));
    return { promise, answer };
  }

  it("a message sent while the probe is still pending runs on V2 once the probe says v2 (no V1 call)", async () => {
    const probe = deferredProbe();
    fetchMock.mockImplementation((url: string) => (url === "/api/chat/v2" && fetchMock.mock.calls.length === 1 ? probe.promise : Promise.resolve(v2Answer())));
    void resolveEngine(); // a mount started the probe; it has not answered yet
    expect(getChatEngine()).toBe("pending");
    expect(sendChatMessage("Kaj je v akciji?")).toBe(true);
    const cid = getState().activeConversationId!;
    // Shown at once: the user message and the typing placeholder.
    expect(getConversation(cid)!.messages.map((m) => [m.role, m.status])).toEqual([
      ["user", "ok"],
      ["assistant", "pending"],
    ]);
    // A second send during the wait is refused (one request per conversation).
    expect(sendChatMessage("Še eno")).toBe(false);
    probe.answer(probeV2());
    await settle(cid);
    expect(getChatEngine()).toBe("v2");
    expect(fetchMock.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? "GET"} ${c[0]}`)).toEqual(["GET /api/chat/v2", "POST /api/chat/v2"]);
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Odgovor V2." });
    expect(engineMarkerOf(assistant(cid))).toBe("v2");
  });

  it("the Home send during a pending probe also runs on V2", async () => {
    const probe = deferredProbe();
    fetchMock.mockImplementation(() => (fetchMock.mock.calls.length === 1 ? probe.promise : Promise.resolve(v2Answer("Iz doma."))));
    const cid = sendChatFromHome("Mleko")!;
    expect(cid).toBeTruthy();
    probe.answer(probeV2());
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat/v2"]);
    expect(engineMarkerOf(assistant(cid))).toBe("v2");
  });

  it("a probe that does not answer within the wait runs the turn on V1 (safe fallback), not cached", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((url: string) => (url === "/api/chat/v2" ? new Promise(() => undefined) : Promise.resolve(v1Ok("Iz V1."))));
      expect(sendChatMessage("Kruh")).toBe(true);
      const cid = getState().activeConversationId!;
      await vi.advanceTimersByTimeAsync(ENGINE_PROBE_WAIT_MS - 50);
      expect(urls()).toEqual(["/api/chat/v2"]);
      expect(assistant(cid).status).toBe("pending");
      await vi.advanceTimersByTimeAsync(100);
      await vi.runOnlyPendingTimersAsync();
      expect(urls()).toEqual(["/api/chat/v2", "/api/chat"]);
      expect(assistant(cid)).toMatchObject({ status: "ok", text: "Iz V1." });
      expect(engineMarkerOf(assistant(cid))).toBe("v1");
      expect(getChatEngine()).toBe("pending"); // the timeout itself is not an answer
    } finally {
      vi.useRealTimers();
    }
  });

  it("probe 404 (V2 off) caches v1: the send uses V1 /api/chat and never POSTs to V2", async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === "/api/chat/v2" ? new Response("not found", { status: 404 }) : v1Ok()));
    expect(sendChatMessage("Jajca")).toBe(true);
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(getChatEngine()).toBe("v1");
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat"]);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "GET" });
    // Cached: the next send goes straight to V1 (src/lib/chat/useChat.ts), no second probe.
    expect(sendChatMessage("Še")).toBe(true);
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat", "/api/chat"]);
  });

  it.each([429, 500, 502, 503])("probe %i (transient) runs the turn on V1 without caching; the next send probes again and gets V2", async (status) => {
    let probes = 0;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/chat/v2" && (init?.method ?? "GET") === "GET") {
        probes++;
        return Promise.resolve(probes === 1 ? Response.json({ error: "x" }, { status }) : probeV2());
      }
      return Promise.resolve(url === "/api/chat/v2" ? v2Answer("Zdaj V2.") : v1Ok("Iz V1."));
    });
    expect(sendChatMessage("Kruh")).toBe(true);
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Iz V1." });
    expect(getChatEngine()).toBe("pending"); // not pinned to V1
    expect(sendChatMessage("Mleko")).toBe(true);
    await settle(cid);
    expect(getChatEngine()).toBe("v2");
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "Zdaj V2." });
  });

  it("final probe statuses are 200, 401, 403, 404 only", () => {
    expect([200, 401, 403, 404].every(isFinalProbeStatus)).toBe(true);
    expect([429, 500, 502, 503, 504, 302].some(isFinalProbeStatus)).toBe(false);
  });

  it("remounts and repeated resolves reuse the cached answer (one probe per page load)", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(probeV2()));
    await Promise.all([resolveEngine(), resolveEngine()]); // Home composer + Chat mounting together
    expect(await resolveEngine()).toBe("v2"); // a later remount (navigation between tabs)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockImplementation(() => Promise.resolve(v2Answer()));
    expect(sendChatMessage("Skuta")).toBe(true); // cached v2 → direct V2 POST, no probe
    const cid = getState().activeConversationId!;
    await settle(cid);
    expect(urls()).toEqual(["/api/chat/v2", "/api/chat/v2"]);
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe("POST");
  });

  it("a probe network error answers v1 for the waiting turn and is retried on the next resolve", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(await resolveEngine()).toBe("v1");
    expect(getChatEngine()).toBe("pending");
    fetchMock.mockResolvedValueOnce(probeV2());
    expect(await resolveEngine()).toBe("v2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retry while the probe is pending waits for it too; a V1 retry clears stale V2 markers", async () => {
    // A failed V2 answer (rate limited) to retry.
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Preveč", code: "rate_limited" }, { status: 429 }));
    sendMessageV2("Hitro");
    const cid = getState().activeConversationId!;
    await settle(cid);
    const failed = assistant(cid);
    expect(failed.status).toBe("error");
    // Probe answers v1 (404); the pending retry runs on V1.
    fetchMock.mockImplementation((url: string) => Promise.resolve(url === "/api/chat/v2" ? new Response("", { status: 404 }) : v1Ok("V1 ponovno.")));
    expect(retryChatMessage(cid, failed.id)).toBe(true);
    await settle(cid);
    expect(assistant(cid)).toMatchObject({ status: "ok", text: "V1 ponovno." });
    expect(engineMarkerOf(assistant(cid))).toBe("v1");
  });
});
