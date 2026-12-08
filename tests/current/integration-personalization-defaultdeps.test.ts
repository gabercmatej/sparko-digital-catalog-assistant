/**
 * S7 FINAL integration: the real defaultDeps() wiring of C4 personalization into /api/chat/v2 (Lead 5's patch plan).
 * - flag off (default): defaultDeps provides no personalization dependency, nothing is read or scheduled, the core input
 *   carries no personalHints, the profile store sees zero commands;
 * - flag on, user not opted in: no hints, nothing written;
 * - flag on, opted in: core gets hints, legacy gets none; the recorded chat_request holds ids only, never message text.
 * Runs against the in-memory FakeRedis (never a real Upstash database); the engine is scripted (no model call).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRepo, optIn, save, currentIn } from "./helpers/personalization";
import type { ProfileRepo } from "@/lib/personalization/store";
import type { ChatEngine, EngineEvent, EngineTurnInput } from "@/lib/assistant/v2/contracts";

const state: { repo: ProfileRepo | null } = { repo: null };

vi.mock("@/lib/personalization/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/personalization/store")>("@/lib/personalization/store");
  return { ...actual, defaultRepo: (opts: { ignoreSwitch?: boolean } = {}) => (opts.ignoreSwitch || process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION === "on" ? state.repo : null) };
});

const { defaultDeps, handleV2 } = await import("@/app/api/chat/v2/handler");
const pers = await import("@/lib/personalization");

const SECRET_TEXT = "Mleko v akciji za mojo tajno zabavo";
const ACCOUNT = "acc-int";

function scriptedEngine(events: EngineEvent[], seen: EngineTurnInput[]): ChatEngine {
  return {
    id: "v2",
    async *run(input: EngineTurnInput) {
      seen.push(input);
      for (const e of events) yield e;
    },
  };
}

async function turnWithDefaultDeps(pipeline: "legacy" | "core", productIds: string[]) {
  const real = await defaultDeps();
  const seen: EngineTurnInput[] = [];
  const tasks: (() => Promise<void>)[] = [];
  const done = { type: "done", mode: "live", pipeline, contextProductIds: productIds } as unknown as EngineEvent;
  const res = await handleV2(
    new Request("http://localhost/api/chat/v2", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost", host: "localhost" },
      body: JSON.stringify({ conversationId: "conv-int", turnId: "t-int-1", text: SECRET_TEXT, history: [] }),
    }),
    {
      // Real personalization wiring from defaultDeps; the auth/quota/engine gates are replaced (no session, no model).
      ...real,
      env: { CHAT_V2_ENABLED: "1", NODE_ENV: "development", CHAT_V2_PIPELINE: pipeline },
      rejectUnauthenticated: async () => null,
      account: async () => ({ id: ACCOUNT, username: "Int", role: "reviewer" }) as never,
      burst: () => ({ allowed: true }),
      liveQuota: async () => ({ allowed: true }),
      engine: () => scriptedEngine([done], seen),
      turnLock: undefined,
      afterResponse: (t) => void tasks.push(t),
    },
  );
  expect(res.status).toBe(200);
  await res.text();
  for (const t of tasks) await t();
  return { real, seen, tasks };
}

let ids: string[] = [];
beforeEach(() => {
  ids = currentIn("mlecni-izdelki").slice(0, 8).map((p) => p.id);
  if (ids.length < 2) ids = currentIn(currentIn("sadje").length ? "sadje" : "meso").slice(0, 8).map((p) => p.id);
});
afterEach(() => {
  vi.unstubAllEnvs();
  state.repo = null;
});

describe("defaultDeps C4 wiring", () => {
  it("flag off (default): no dependency, no hints, nothing scheduled, the profile store is never touched", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "");
    const { redis, repo, deps } = makeRepo();
    state.repo = repo;
    await optIn(ACCOUNT, deps()); // even an opted-in profile must not be read or written while the switch is off
    const before = redis.commandCount;
    const { real, seen, tasks } = await turnWithDefaultDeps("core", ids);
    expect(real.personalization).toBeUndefined();
    expect("personalHints" in seen[0]).toBe(false);
    expect(tasks).toEqual([]);
    expect(redis.commandCount).toBe(before);
  });

  it("flag on, user not opted in: no hints, nothing written", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "on");
    const { repo } = makeRepo();
    state.repo = repo;
    const { real, seen } = await turnWithDefaultDeps("core", ids);
    expect(real.personalization).toBeDefined();
    expect("personalHints" in seen[0]).toBe(false);
    expect(await repo.load(ACCOUNT)).toBeNull();
  });

  it("flag on, opted in: legacy gets no hints; the recorded chat_request carries ids only, never message text", async () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", "on");
    const { repo, deps } = makeRepo();
    state.repo = repo;
    await optIn(ACCOUNT, deps());
    await pers.recordShoppingEvent({ id: ACCOUNT }, [save(ids[0]), save(ids[1])], deps());

    const legacy = await turnWithDefaultDeps("legacy", ids);
    expect("personalHints" in legacy.seen[0]).toBe(false);
    expect(legacy.seen[0]).toEqual(expect.objectContaining({ text: SECRET_TEXT }));

    const core = await turnWithDefaultDeps("core", ids);
    expect(core.seen[0].personalHints).toBeTruthy();
    const stored = JSON.stringify(await repo.load(ACCOUNT));
    expect(stored).toContain("chat:t-int-1");
    expect(stored).not.toContain(SECRET_TEXT);
    expect(stored).not.toMatch(/tajno|zabavo/);
  });
});
