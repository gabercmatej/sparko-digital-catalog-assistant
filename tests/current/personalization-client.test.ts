/**
 * Browser-side personalization helpers (src/components/personalization): nothing is sent while the switch is off or
 * the user has not opted in, events are batched (<= 20 per request), and server recommendations are merged with
 * the local Moj katalog list without duplicates or losing the local fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Recommendation } from "@/lib/recommendations";
import type { RecItem } from "@/lib/personalization/rank";
import { fetchRecommendations, resetPersonalizationClient, setPersonalizationEnabled, trackEvents } from "@/components/personalization/api";
import { mergeRecommendations } from "@/components/personalization/usePersonalRecommendations";

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let enabled = false;

function fakeFetch(url: string, init: RequestInit = {}) {
  const method = init.method ?? "GET";
  calls.push({ url, method, body: init.body ? JSON.parse(String(init.body)) : undefined });
  const body = url.endsWith("/recommendations") ? { enabled, items: [] } : url.endsWith("/events") ? { enabled, outcomes: {} } : { enabled, preferences: [] };
  return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
}

const save = (i: number) => ({ type: "save" as const, eventId: `save:p${i}:1`, productId: `p${i}` });
const settle = async () => {
  await vi.advanceTimersByTimeAsync(2000);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  calls = [];
  enabled = false;
  resetPersonalizationClient();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "on");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("client events", () => {
  it("sends nothing at all while the global switch is off", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
    trackEvents([save(1)]);
    expect(await fetchRecommendations({ surface: "home", savedProductIds: [], limit: 6 })).toBeNull();
    await settle();
    expect(calls).toEqual([]);
  });

  it("asks once whether the user opted in and drops the events when not", async () => {
    trackEvents([save(1), save(2)]);
    await settle();
    expect(calls.map((c) => c.method + " " + c.url)).toEqual(["GET /api/personalization"]);
  });

  it("batches events (<= 20 per request) once the user opted in, without free text", async () => {
    enabled = true;
    trackEvents(Array.from({ length: 25 }, (_, i) => save(i)));
    await settle();
    const posts = calls.filter((c) => c.url === "/api/personalization/events");
    expect(posts.map((c) => (c.body as { events: unknown[] }).events.length)).toEqual([20, 5]);
    expect(JSON.stringify(posts)).not.toMatch(/query|text/);
  });

  it("F3: before opt-in, recommendations are never requested (no product ids leave the browser)", async () => {
    for (const surface of ["home", "collection", "discounts", "new_catalogs"] as const) {
      expect(await fetchRecommendations({ surface, savedProductIds: ["p1", "p2"], excludeIds: ["p3"], limit: 6 })).toBeNull();
    }
    await settle();
    expect(calls.map((c) => c.method + " " + c.url)).toEqual(["GET /api/personalization"]);
    expect(JSON.stringify(calls)).not.toMatch(/p1|p2|p3/);
  });

  it("F3: after opt-in the request is sent; after opt-out it stops again", async () => {
    enabled = true;
    expect(await fetchRecommendations({ surface: "home", savedProductIds: ["p1"], limit: 6 })).toEqual({ enabled: true, items: [] });
    expect(calls.filter((c) => c.url === "/api/personalization/recommendations")).toHaveLength(1);
    enabled = false;
    await setPersonalizationEnabled(false);
    calls = [];
    expect(await fetchRecommendations({ surface: "home", savedProductIds: ["p1"], limit: 6 })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("clamps recommendation requests to the server bounds", async () => {
    enabled = true;
    await fetchRecommendations({ surface: "collection", savedProductIds: Array.from({ length: 400 }, (_, i) => `p${i}`), limit: 50 });
    const body = calls.find((c) => c.url === "/api/personalization/recommendations")!.body as { savedProductIds: string[]; limit: number };
    expect(body.savedProductIds).toHaveLength(300);
    expect(body.limit).toBe(12);
  });
});

describe("mergeRecommendations", () => {
  const local = (id: string): Recommendation => ({ productId: id, offerId: `o-${id}`, score: 1, signals: [], reason: "lokalno", editorial: false });
  const server = (id: string, personalized = true): RecItem => ({ productId: id, offerId: `o-${id}`, reasonCode: "explicit_preference", reasonText: "Ker te zanima kava.", personalized } as RecItem);

  it("keeps the local list unchanged when there is no server answer", () => {
    const l = [local("a"), local("b")];
    expect(mergeRecommendations(null, l, 18)).toBe(l);
  });

  it("puts server items first, dedupes, fills from local and respects the limit", () => {
    const out = mergeRecommendations([server("x"), server("a", false)], [local("a"), local("b"), local("c")], 3);
    expect(out.map((r) => r.productId)).toEqual(["x", "a", "b"]);
    expect(out[0]).toMatchObject({ reason: "Ker te zanima kava.", editorial: false });
    expect(out[1].editorial).toBe(true);
  });
});
