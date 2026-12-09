/**
 * S8 Lead 4: personalization ships DISABLED. With NEXT_PUBLIC_SPARKO_PERSONALIZATION unset (or "off") nothing is
 * learned, nothing is read and no personalization payload exists: routes 404, the client never calls fetch, the lib
 * never touches the store (even for a profile that was opted in while the switch was ON) and chat v2 gets no
 * personalization dependency. A positive control (flag "on") proves the same probes DO reach the store / fetch, so
 * the OFF assertions are not vacuous. Redis only through FakeRedis (in-memory); no network, no model calls.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRedis, FAKE_TOKEN, FAKE_URL, fakeFetch } from "../support/fake-upstash";

const state: { sessionCalls: number } = { sessionCalls: 0 };

vi.mock("@/lib/auth/server", async () => {
  const origin = await vi.importActual<typeof import("@/lib/auth/origin")>("@/lib/auth/origin");
  return {
    ...origin,
    getSessionState: async () => {
      state.sessionCalls += 1;
      return { sid: "s", slot: 0, account: { id: "acc-off", username: "t", role: "reviewer" } };
    },
    storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503 }),
    rejectUnauthenticated: async () => null,
    getSession: async () => ({ account: { id: "acc-off", username: "t", role: "reviewer" } }),
  };
});

const root = await import("@/app/api/personalization/route");
const eventsRoute = await import("@/app/api/personalization/events/route");
const recsRoute = await import("@/app/api/personalization/recommendations/route");
const prefsRoute = await import("@/app/api/personalization/preferences/[key]/route");
const pers = await import("@/lib/personalization");
const client = await import("@/components/personalization/api");
const { defaultDeps, handleV2 } = await import("@/app/api/chat/v2/handler");
import type { ChatEngine, EngineEvent, EngineTurnInput } from "@/lib/assistant/v2/contracts";
import { products } from "@/lib/catalog";

const ACC = { id: "acc-off" };
const HOST = "sparko.test";
const OFF_VALUES: [string, string | undefined][] = [
  ["unset", undefined],
  ["off", "off"],
];

let redis: FakeRedis;
let commands: string[][];
let fetchSpy: ReturnType<typeof vi.fn>;
let prefixSeq = 0;

function setFlag(v: string | undefined) {
  if (v === undefined) vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
  else vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", v);
  if (v === undefined) delete process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION;
}

/** Real default wiring (getStore -> Upstash REST) pointed at the in-memory fake through globalThis.fetch. */
function installFakeUpstash() {
  redis = new FakeRedis();
  commands = [];
  const origExec = redis.exec.bind(redis);
  redis.exec = (cmd: string[]) => {
    commands.push(cmd);
    return origExec(cmd);
  };
  fetchSpy = vi.fn(fakeFetch(redis));
  vi.stubGlobal("fetch", fetchSpy);
  vi.stubEnv("UPSTASH_REDIS_REST_URL", FAKE_URL);
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", FAKE_TOKEN);
  vi.stubEnv("SPARKO_STORE_PREFIX", `off${++prefixSeq}:`); // new prefix => getStore() rebuilds with the current fetch
}

function req(path: string, method: string, body?: unknown) {
  return new Request(`https://${HOST}${path}`, {
    method,
    headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const pctx = (key: string) => ({ params: Promise.resolve({ key }) });

const aProduct = products.find((p) => p.categories.length > 0)!;
const saveEvent = (n: number) => ({ type: "save" as const, eventId: `save:${aProduct.id}:${n}`, productId: aProduct.id });

/** Opt a user in and let them learn something while the switch is ON (the "data exists" precondition for OFF tests). */
async function seedOptedInProfile() {
  setFlag("on");
  await pers.setEnabled(ACC, true);
  const r = await pers.recordShoppingEvent(ACC, [saveEvent(1)]);
  expect(r.outcomes.applied).toBe(1);
  expect(redis.keys().some((k) => k.includes(":pers:"))).toBe(true);
  commands.length = 0;
  fetchSpy.mockClear();
  state.sessionCalls = 0;
}

beforeEach(() => {
  installFakeUpstash();
  state.sessionCalls = 0;
  client.resetPersonalizationClient();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useFakeTimers({ toFake: ["Date"] }); // restore what tests/unit/setup.ts pins (timers stay real)
});

describe.each(OFF_VALUES)("flag %s: routes", (_label, value) => {
  it("every personalization method except the root DELETE answers 404 and never reaches session or store", async () => {
    await seedOptedInProfile();
    setFlag(value);
    const responses = [
      await root.GET(req("/api/personalization", "GET")),
      await root.PUT(req("/api/personalization", "PUT", { enabled: true })),
      await eventsRoute.POST(req("/api/personalization/events", "POST", { events: [saveEvent(2)] })),
      await recsRoute.POST(req("/api/personalization/recommendations", "POST", { surface: "home", savedProductIds: [aProduct.id] })),
      await prefsRoute.PATCH(req("/api/personalization/preferences/category:kava", "PATCH", { polarity: "dislike" }), pctx("category:kava")),
      await prefsRoute.DELETE(req("/api/personalization/preferences/category:kava", "DELETE"), pctx("category:kava")),
    ];
    for (const r of responses) {
      expect(r.status).toBe(404);
      expect((await r.json()).code).toBe("disabled");
    }
    expect(state.sessionCalls).toBe(0);
    expect(commands).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the module exports exactly the methods covered above (a new method must be added to this test)", () => {
    const methods = (m: object) => Object.keys(m).filter((k) => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(k)).sort();
    expect(methods(root)).toEqual(["DELETE", "GET", "PUT"]);
    expect(methods(eventsRoute)).toEqual(["POST"]);
    expect(methods(recsRoute)).toEqual(["POST"]);
    expect(methods(prefsRoute)).toEqual(["DELETE", "PATCH"]);
  });

  it("root DELETE stays available for erasure: only DEL commands, never SET/EVAL; the data is gone", async () => {
    await seedOptedInProfile();
    setFlag(value);
    const r = await root.DELETE(req("/api/personalization", "DELETE"));
    expect(r.status).toBe(200);
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(["DEL", "UNLINK"]).toContain(c[0].toUpperCase());
    expect(redis.keys().some((k) => k.includes(":pers:"))).toBe(false);
  });
});

describe.each(OFF_VALUES)("flag %s: client", (_label, value) => {
  beforeEach(() => setFlag(value));

  it("guarded functions make zero fetch calls and return the inert value", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    expect(await client.fetchProfile()).toBeNull();
    expect(await client.isEnabledForMe()).toBe(false);
    expect(await client.fetchRecommendations({ surface: "home", savedProductIds: [aProduct.id], limit: 6 })).toBeNull();
    client.trackEvents([{ type: "save", eventId: "save:x:1", productId: "x" }]);
    client.trackRecommendationAccepted("home", aProduct.id);
    await vi.advanceTimersByTimeAsync(5000); // would flush the queue if anything had been queued
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the mutators are self-guarded: zero fetch calls when OFF (only the erase-all DELETE may still go out)", async () => {
    expect(await client.setPersonalizationEnabled(true)).toBeNull();
    expect(await client.correctPreference("category:sadje", "like")).toBeNull();
    expect(await client.removePreference("category:sadje")).toBeNull();
    await client.sendEventsNow([{ type: "save", eventId: "save:x:1", productId: "x" }]);
    await client.stateDietary("vegansko");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("PersonalizationSettings is the only caller of the mutating functions and renders null before any call when OFF", () => {
    // Second layer: besides the self-guard in api.ts (S8), the mutators' sole caller is gated. Proven statically.
    const mutators = ["setPersonalizationEnabled", "correctPreference", "removePreference", "deleteAllPersonalizationData", "sendEventsNow", "stateDietary"];
    const callers = srcFiles().filter((f) => {
      if (f.rel.endsWith(`components${sep}personalization${sep}api.ts`)) return false;
      return /from "[^"]*personalization\/api"|from "\.\/api"/.test(f.text) && mutators.some((m) => new RegExp(`\\b${m}\\b`).test(f.text));
    });
    expect(callers.map((f) => f.rel.split(sep).join("/"))).toEqual(["src/components/personalization/PersonalizationSettings.tsx"]);
    const text = callers[0].text;
    expect(text).toMatch(/const available = isPersonalizationAvailable\(\)/);
    const gate = text.indexOf("if (!available) return null;");
    expect(gate).toBeGreaterThan(0);
    for (const m of mutators) {
      const at = text.search(new RegExp(`\\b${m}\\(`));
      if (at >= 0) expect(at).toBeGreaterThan(gate); // every call site sits after the gate
    }
  });
});

function srcFiles(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  const base = join(process.cwd(), "src");
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name)) out.push({ rel: relative(process.cwd(), full), text: readFileSync(full, "utf8") });
    }
  };
  walk(base);
  return out;
}

describe("static guard", () => {
  it("every src file that references /api/personalization is server-side personalization code or references isPersonalizationAvailable", () => {
    const hits = srcFiles().filter((f) => f.text.includes("/api/personalization"));
    expect(hits.length).toBeGreaterThanOrEqual(5); // 4 routes + client api (non-vacuous)
    const bad = hits.filter((f) => {
      const rel = f.rel.split(sep).join("/");
      if (rel.startsWith("src/app/api/personalization/") || rel.startsWith("src/lib/personalization/")) return false;
      return !f.text.includes("isPersonalizationAvailable");
    });
    expect(bad.map((f) => f.rel)).toEqual([]);
  });

  it("every personalization UI / hook file and the chat client never leak personalization into the request", () => {
    const all = srcFiles();
    const byRel = (suffix: string) => all.find((f) => f.rel.split(sep).join("/") === suffix)!.text;
    // Components that fetch or run effects gate on the flag.
    for (const f of ["src/components/personalization/PersonalizationTracker.tsx", "src/components/personalization/usePersonalRecommendations.ts", "src/components/personalization/PersonalizationSettings.tsx", "src/components/personalization/api.ts"]) {
      expect(byRel(f), f).toContain("isPersonalizationAvailable");
    }
    // Chat client request bodies carry no personalization data (the server adds hints; the browser never sends them).
    for (const f of ["src/components/chat/v2/chatV2.ts", "src/lib/chat/useChat.ts", "src/components/chat/ChatView.tsx", "src/components/home/HomeComposer.tsx"]) {
      expect(byRel(f), f).not.toMatch(/personali[sz]|personalHints/i);
    }
    expect(byRel("src/components/chat/v2/chatV2.ts")).toContain("const body = { conversationId, turnId: `t-${userMessageId}`, text, history, savedProductIds: req.savedProductIds, spPlus: req.spPlus };");
  });
});

describe.each(OFF_VALUES)("flag %s: lib with default deps", (_label, value) => {
  it("recordShoppingEvent, getRecommendationsWithState, getChatPersonalizationContext do zero store reads/writes even for an opted-in profile", async () => {
    await seedOptedInProfile();
    setFlag(value);
    const rec = await pers.recordShoppingEvent(ACC, [saveEvent(3)]);
    expect(rec.enabled).toBe(false);
    expect(rec.outcomes.applied).toBe(0);
    const recs = await pers.getRecommendationsWithState(ACC, { surface: "home", savedProductIds: [aProduct.id] } as never);
    expect(recs.enabled).toBe(false);
    expect(await pers.getChatPersonalizationContext(ACC)).toBeNull();
    expect(commands).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("positive control (flag on)", () => {
  it("the same default-deps paths DO reach the store, so the OFF assertions are meaningful", async () => {
    setFlag("on");
    await pers.setEnabled(ACC, true);
    commands.length = 0;
    fetchSpy.mockClear();

    const rec = await pers.recordShoppingEvent(ACC, [saveEvent(9)]);
    expect(rec.enabled).toBe(true);
    expect(rec.outcomes.applied).toBe(1);
    expect(commands.some((c) => c[0].toUpperCase() === "EVAL")).toBe(true);
    expect(fetchSpy).toHaveBeenCalled();

    commands.length = 0;
    const state2 = await pers.getRecommendationsWithState(ACC, { surface: "home", savedProductIds: [aProduct.id] } as never);
    expect(state2.enabled).toBe(true);
    expect(commands.some((c) => c[0].toUpperCase() === "GET")).toBe(true);
  });

  it("routes answer (not 404) and touch the store; client functions call fetch", async () => {
    setFlag("on");
    const r = await root.PUT(req("/api/personalization", "PUT", { enabled: true }));
    expect(r.status).toBe(200);
    expect(state.sessionCalls).toBeGreaterThan(0);
    expect(commands.length).toBeGreaterThan(0);

    fetchSpy.mockClear();
    const clientFetch = vi.fn(async () => new Response(JSON.stringify({ enabled: true, preferences: [] }), { status: 200 }));
    vi.stubGlobal("fetch", clientFetch);
    expect(await client.fetchProfile()).not.toBeNull();
    expect(clientFetch).toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ chat v2

function scriptedEngine(seen: EngineTurnInput[]): ChatEngine {
  const done = { type: "done", mode: "live", pipeline: "core", contextProductIds: [aProduct.id] } as unknown as EngineEvent;
  return {
    id: "v2",
    async *run(input: EngineTurnInput) {
      seen.push(input);
      yield done;
    },
  };
}

async function chatTurn() {
  const real = await defaultDeps();
  const seen: EngineTurnInput[] = [];
  const tasks: (() => Promise<void>)[] = [];
  const res = await handleV2(
    new Request("http://localhost/api/chat/v2", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
      body: JSON.stringify({ conversationId: "conv-off", turnId: "t-off-1", text: "Kje je mleko?", history: [], savedProductIds: [aProduct.id] }),
    }),
    {
      ...real,
      env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development", CHAT_V2_PIPELINE: "core" },
      rejectUnauthenticated: async () => null,
      account: async () => ({ id: ACC.id, username: "Off", role: "reviewer" }) as never,
      burst: () => ({ allowed: true }),
      liveQuota: async () => ({ allowed: true }),
      engine: () => scriptedEngine(seen),
      turnLock: undefined,
      afterResponse: (t) => void tasks.push(t),
    },
  );
  expect(res.status).toBe(200);
  const text = await res.text();
  for (const t of tasks) await t();
  return { real, seen, tasks, text };
}

/** Commands on personalization / preferred-store keys (the chat session store may legitimately run other commands). */
const persCommands = () => commands.filter((c) => c.some((a) => typeof a === "string" && /:(pers|pref):/.test(a)));

describe.each(OFF_VALUES)("flag %s: chat v2", (_label, value) => {
  it("defaultDeps has no personalization provider; the engine input and the response carry no personalization", async () => {
    await seedOptedInProfile();
    setFlag(value);
    const { real, seen, tasks, text } = await chatTurn();
    expect(real.personalization).toBeUndefined();
    expect("personalization" in real).toBe(false);
    expect("personalHints" in seen[0]).toBe(false);
    expect(JSON.stringify(seen[0])).not.toMatch(/personali[sz]|personalHints/i);
    expect(text).not.toMatch(/personali[sz]|personalHints/i);
    expect(tasks).toEqual([]);
    expect(persCommands()).toEqual([]);
  });
});

describe("positive control (flag on): chat v2", () => {
  it("defaultDeps provides the personalization dependency and it reaches the store", async () => {
    setFlag("on");
    const { real } = await chatTurn();
    expect(real.personalization).toBeDefined();
    commands.length = 0;
    await real.personalization!.chatHints(ACC.id);
    expect(persCommands().length).toBeGreaterThan(0);
  });
});
