/**
 * /api/personalization route handlers: feature switch, CSRF, auth, body bounds, opt-in/out, events, recommendations,
 * correct/remove one preference, delete all. Runs against the in-memory FakeRedis (never a real Upstash database).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentIn, makeRepo, save } from "./helpers/personalization";
import type { ProfileRepo } from "@/lib/personalization/store";

const state: { signedIn: boolean | "unavailable"; repo: ProfileRepo | null } = { signedIn: true, repo: null };

vi.mock("@/lib/auth/server", async () => {
  const origin = await vi.importActual<typeof import("@/lib/auth/origin")>("@/lib/auth/origin");
  return {
    ...origin,
    getSessionState: async () => (state.signedIn === "unavailable" ? "unavailable" : state.signedIn ? { sid: "s", slot: 0, account: { id: "acc-api", username: "t", role: "reviewer" } } : null),
    storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503 }),
  };
});
vi.mock("@/lib/personalization/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/personalization/store")>("@/lib/personalization/store");
  return { ...actual, defaultRepo: (opts: { ignoreSwitch?: boolean } = {}) => (opts.ignoreSwitch || process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION === "on" ? state.repo : null) };
});

const root = await import("@/app/api/personalization/route");
const events = await import("@/app/api/personalization/events/route");
const recs = await import("@/app/api/personalization/recommendations/route");
const prefs = await import("@/app/api/personalization/preferences/[key]/route");

const HOST = "sparko.test";
function req(path: string, method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`https://${HOST}${path}`, {
    method,
    headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}
const ctx = (key: string) => ({ params: Promise.resolve({ key }) });

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "on");
  state.signedIn = true;
  state.repo = makeRepo().repo;
});
afterEach(() => vi.unstubAllEnvs());

describe("guards", () => {
  it("answers 404 on every route while the feature switch is off (default)", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
    expect((await root.GET(req("/api/personalization", "GET"))).status).toBe(404);
    expect((await events.POST(req("/api/personalization/events", "POST", { events: [save("x")] }))).status).toBe(404);
    expect((await recs.POST(req("/api/personalization/recommendations", "POST", {}))).status).toBe(404);
  });

  it("rejects cross-site requests, signed-out users and an unavailable session store", async () => {
    expect((await root.PUT(req("/api/personalization", "PUT", { enabled: true }, { origin: "https://evil.example" }))).status).toBe(403);
    state.signedIn = false;
    expect((await root.GET(req("/api/personalization", "GET"))).status).toBe(401);
    state.signedIn = "unavailable";
    expect((await root.GET(req("/api/personalization", "GET"))).status).toBe(503);
  });

  it("rejects malformed, oversized and out-of-bounds bodies", async () => {
    expect((await root.PUT(req("/api/personalization", "PUT", "{nope"))).status).toBe(400);
    expect((await root.PUT(req("/api/personalization", "PUT", { enabled: "yes" }))).status).toBe(400);
    expect((await events.POST(req("/api/personalization/events", "POST", { events: [] }))).status).toBe(400);
    expect((await events.POST(req("/api/personalization/events", "POST", { events: Array.from({ length: 21 }, (_, i) => save(`p${i}`)) }))).status).toBe(400);
    expect((await events.POST(req("/api/personalization/events", "POST", JSON.stringify({ events: [save("x")], pad: "x".repeat(20_000) })))).status).toBe(413);
    expect((await recs.POST(req("/api/personalization/recommendations", "POST", { limit: 50 }))).status).toBe(400);
    expect((await recs.POST(req("/api/personalization/recommendations", "POST", { surface: "chat" }))).status).toBe(400);
  });

  it("answers 503 (not a crash) when the profile store is not configured", async () => {
    state.repo = null;
    expect((await root.PUT(req("/api/personalization", "PUT", { enabled: true }))).status).toBe(503);
    const r = await recs.POST(req("/api/personalization/recommendations", "POST", {}));
    expect(r.status).toBe(200);
    expect((await r.json()).enabled).toBe(false);
  });
});

describe("controls end to end", () => {
  const kava = currentIn("kava").slice(0, 3).map((p) => p.id);

  it("off by default: events are not learned and recommendations are not personalized", async () => {
    const view = await (await root.GET(req("/api/personalization", "GET"))).json();
    expect(view).toMatchObject({ enabled: false, preferences: [] });
    const ev = await (await events.POST(req("/api/personalization/events", "POST", { events: kava.map(save) }))).json();
    expect(ev.enabled).toBe(false);
    expect(ev.outcomes.applied).toBe(0);
    const r = await (await recs.POST(req("/api/personalization/recommendations", "POST", { surface: "home" }))).json();
    expect(r.enabled).toBe(false);
    expect(r.items.every((i: { personalized: boolean }) => !i.personalized)).toBe(true);
  });

  it("opt in → learn → view → correct → remove → delete all", async () => {
    expect((await (await root.PUT(req("/api/personalization", "PUT", { enabled: true }))).json()).enabled).toBe(true);
    const ev = await (await events.POST(req("/api/personalization/events", "POST", { events: kava.map(save) }))).json();
    expect(ev.outcomes.applied).toBe(kava.length);
    // Idempotent: the same events again change nothing.
    const again = await (await events.POST(req("/api/personalization/events", "POST", { events: kava.map((id, i) => ({ type: "save", eventId: `fixed:${i}`, productId: id })) }))).json();
    expect(again.outcomes.applied).toBe(kava.length);
    const dup = await (await events.POST(req("/api/personalization/events", "POST", { events: kava.map((id, i) => ({ type: "save", eventId: `fixed:${i}`, productId: id })) }))).json();
    expect(dup.outcomes.duplicate).toBe(kava.length);

    const view = await (await root.GET(req("/api/personalization", "GET"))).json();
    const cat = view.preferences.find((p: { key: string }) => p.key === "category:kava");
    expect(cat).toMatchObject({ source: "inferred", polarity: "like" });

    const r = await (await recs.POST(req("/api/personalization/recommendations", "POST", { surface: "home", savedProductIds: kava }))).json();
    expect(r.enabled).toBe(true);
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.items.some((i: { productId: string }) => kava.includes(i.productId))).toBe(false);

    const corrected = await prefs.PATCH(req("/api/personalization/preferences/category%3Akava", "PATCH", { polarity: "dislike" }), ctx("category:kava"));
    expect(corrected.status).toBe(200);
    expect((await corrected.json()).preferences.find((p: { key: string }) => p.key === "category:kava")).toMatchObject({ source: "explicit", polarity: "dislike" });

    expect((await prefs.DELETE(req("/api/personalization/preferences/category%3Akava", "DELETE"), ctx("category:kava"))).status).toBe(200);
    expect((await prefs.DELETE(req("/api/personalization/preferences/category%3Akava", "DELETE"), ctx("category:kava"))).status).toBe(404);
    expect((await prefs.DELETE(req("/api/personalization/preferences/x", "DELETE"), ctx("nokind"))).status).toBe(400);

    expect((await root.DELETE(req("/api/personalization", "DELETE"))).status).toBe(200);
    expect(await (await root.GET(req("/api/personalization", "GET"))).json()).toMatchObject({ enabled: false, preferences: [] });
  });

  it("delete all still works after the feature switch was turned off", async () => {
    await root.PUT(req("/api/personalization", "PUT", { enabled: true }));
    await events.POST(req("/api/personalization/events", "POST", { events: kava.map(save) }));
    const repo = state.repo!;
    expect(await repo.load("acc-api")).not.toBeNull();
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
    expect((await root.GET(req("/api/personalization", "GET"))).status).toBe(404);
    expect((await root.DELETE(req("/api/personalization", "DELETE", undefined, { origin: "https://evil.example" }))).status).toBe(403);
    expect((await root.DELETE(req("/api/personalization", "DELETE"))).status).toBe(200);
    expect(await repo.load("acc-api")).toBeNull();
  });

  it("never accepts free text as a signal", async () => {
    await root.PUT(req("/api/personalization", "PUT", { enabled: true }));
    const ev = await (await events.POST(req("/api/personalization/events", "POST", { events: [{ type: "search", eventId: "s1", query: "brez glutena za otroka" }] }))).json();
    const raw = JSON.stringify(await state.repo!.load("acc-api"));
    expect(raw).not.toContain("glutena");
    expect(raw).not.toContain("otroka");
    expect(ev.outcomes.applied + ev.outcomes.ignored + ev.outcomes.invalid).toBe(1);
  });
});

describe("S8 consent, controls and conflicts (routes)", () => {
  it("creates no key before opt-in: events, recommendations and view are read-only for an account without a profile", async () => {
    const m = makeRepo();
    state.repo = m.repo;
    const kava = currentIn("kava").slice(0, 2).map((p) => p.id);
    const res = await events.POST(req("/api/personalization/events", "POST", { events: kava.map(save) }));
    expect(res.status).toBe(200);
    expect((await res.json()).enabled).toBe(false);
    expect((await recs.POST(req("/api/personalization/recommendations", "POST", { surface: "home" }))).status).toBe(200);
    expect((await root.GET(req("/api/personalization", "GET"))).status).toBe(200);
    expect(m.redis.keys()).toEqual([]);
  });

  it("disable keeps only non-sensitive explicit settings; re-enable records a fresh consentAt; delete all leaves no key", async () => {
    const m = makeRepo();
    state.repo = m.repo;
    await root.PUT(req("/api/personalization", "PUT", { enabled: true }));
    await events.POST(req("/api/personalization/events", "POST", { events: [{ type: "stated_preference", eventId: "st:1", preference: { kind: "dietary", value: "vegansko", polarity: "like" } }] }));
    const off = await (await root.PUT(req("/api/personalization", "PUT", { enabled: false }))).json();
    expect(off.enabled).toBe(false);
    expect(JSON.stringify(off.preferences)).not.toContain("vegansko");
    const first = (await (await root.PUT(req("/api/personalization", "PUT", { enabled: true }))).json()).consentAt;
    expect(typeof first).toBe("string");
    expect((await root.DELETE(req("/api/personalization", "DELETE"))).status).toBe(200);
    expect(m.redis.keys()).toEqual([]);
  });

  it("an always-conflicting store answers 503 (unavailable) and writes nothing more", async () => {
    const m = makeRepo();
    await root.PUT(req("/api/personalization", "PUT", { enabled: true })).catch(() => undefined);
    state.repo = { ...m.repo, update: async () => { throw new (await import("@/lib/personalization/store")).PersonalizationConflictError(); } };
    const res = await events.POST(req("/api/personalization/events", "POST", { events: [save("x")] }));
    expect(res.status).toBe(503);
    expect(m.redis.keys()).toEqual([]);
  });
});
