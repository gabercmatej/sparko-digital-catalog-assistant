/**
 * Client side of the Chat V2 switch (src/components/chat/v2/chatV2.ts): the engine comes only from the server probe,
 * V1 /api/chat takes the turn when V2 fails before its first token, and the archive marker from `done` is stored.
 * fetch is stubbed; no network, no model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyStoreActions, archiveMarkerOf, readProbe, retryMessageV2, sendMessageV2, turnProductIds } from "@/components/chat/v2/chatV2";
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
