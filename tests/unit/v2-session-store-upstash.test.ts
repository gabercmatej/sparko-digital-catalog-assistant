import { describe, expect, it } from "vitest";
import { createStore, StoreError } from "@/lib/auth/store";
import type { SessionState } from "@/lib/assistant/v2/contracts";
import { InMemorySessionStore } from "@/lib/assistant/v2/sessionStore";
import { CAS_SCRIPT, CHAT2_PREFIX, chat2Store, selectSessionStore, UpstashSessionStore } from "@/lib/assistant/v2/sessionStoreUpstash";

type Entry = { value: string; ttl: number | null };

/** Minimal in-memory Upstash REST fake. EVAL is recognised by CAS_SCRIPT and implements its documented semantics. */
function fakeUpstash(opts: { status?: number } = {}) {
  const data = new Map<string, Entry>();
  const log: string[][] = [];
  const exec = (cmd: string[]): unknown => {
    log.push(cmd);
    const [name, ...a] = cmd;
    switch (name.toUpperCase()) {
      case "GET":
        return data.get(a[0])?.value ?? null;
      case "SET": {
        const nx = a.slice(2).some((x) => x.toUpperCase() === "NX");
        if (nx && data.has(a[0])) return null;
        const exIdx = a.findIndex((x, i) => i >= 2 && x.toUpperCase() === "EX");
        data.set(a[0], { value: a[1], ttl: exIdx > -1 ? Number(a[exIdx + 1]) : null });
        return "OK";
      }
      case "DEL":
        return data.delete(a[0]) ? 1 : 0;
      case "INCR": {
        const n = Number(data.get(a[0])?.value ?? 0) + 1;
        data.set(a[0], { value: String(n), ttl: data.get(a[0])?.ttl ?? null });
        return n;
      }
      case "EXPIRE": {
        const e = data.get(a[0]);
        if (!e) return 0;
        e.ttl = Number(a[1]);
        return 1;
      }
      case "EVAL": {
        if (a[0] !== CAS_SCRIPT) throw new Error("unknown script");
        const [, , key, expected, value, ttl] = a;
        const cur = data.get(key)?.value;
        if (expected === "") {
          if (cur !== undefined) return 0;
        } else {
          if (cur === undefined) return 0;
          let v: unknown;
          try {
            v = (JSON.parse(cur) as { v?: unknown }).v;
          } catch {
            return 0;
          }
          if (Number(v) !== Number(expected)) return 0;
        }
        data.set(key, { value, ttl: Number(ttl) });
        return 1;
      }
      default:
        throw new Error(`unsupported ${name}`);
    }
  };
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (opts.status) return new Response("boom", { status: opts.status });
    const cmds = JSON.parse(String(init?.body)) as string[][];
    return new Response(JSON.stringify(cmds.map((c) => ({ result: exec(c) }))), { status: 200 });
  };
  return { data, log, fetchImpl };
}

function setup(opts: { status?: number; ttlSeconds?: number } = {}) {
  const fake = fakeUpstash(opts);
  const store = createStore({ url: "https://fake.upstash.test", token: "t", prefix: "sparko:chat2:", fetchImpl: fake.fetchImpl });
  return { ...fake, store, sut: new UpstashSessionStore(store, { ttlSeconds: opts.ttlSeconds }) };
}

const state = (v: number, summary = "s"): SessionState => ({ v, goal: null, constraints: {}, referents: { shown: [] }, basket: null, summary });

describe("UpstashSessionStore", () => {
  it("uses the prefixed key and passes the 24 h TTL", async () => {
    const { sut, data } = setup();
    expect(await sut.put("u1", "c1", state(1), null)).toBe("ok");
    const e = data.get("sparko:chat2:state:u1:c1");
    expect(e?.ttl).toBe(86400);
    expect(JSON.parse(e!.value)).toMatchObject({ v: 1 });
  });

  it("honours a custom ttl", async () => {
    const { sut, data } = setup({ ttlSeconds: 60 });
    await sut.put("u1", "c1", state(1), null);
    expect(data.get("sparko:chat2:state:u1:c1")?.ttl).toBe(60);
  });

  it("get returns null for missing and corrupt values", async () => {
    const { sut, data } = setup();
    expect(await sut.get("u1", "c1")).toBeNull();
    data.set("sparko:chat2:state:u1:c1", { value: "{not json", ttl: null });
    expect(await sut.get("u1", "c1")).toBeNull();
    data.set("sparko:chat2:state:u1:c1", { value: "42", ttl: null });
    expect(await sut.get("u1", "c1")).toBeNull();
  });

  it("round-trips state", async () => {
    const { sut } = setup();
    await sut.put("u1", "c1", state(1, "hello"), null);
    expect(await sut.get("u1", "c1")).toEqual(state(1, "hello"));
  });

  it("create-only put: ok once, then conflict", async () => {
    const { sut } = setup();
    expect(await sut.put("u1", "c1", state(1), null)).toBe("ok");
    expect(await sut.put("u1", "c1", state(1, "other"), null)).toBe("conflict");
    expect((await sut.get("u1", "c1"))?.summary).toBe("s");
  });

  it("CAS: matching v ok, stale v conflict, missing key with number conflict", async () => {
    const { sut } = setup();
    expect(await sut.put("u1", "c1", state(5), 4)).toBe("conflict");
    expect(await sut.get("u1", "c1")).toBeNull();
    await sut.put("u1", "c1", state(1), null);
    expect(await sut.put("u1", "c1", state(2), 1)).toBe("ok");
    expect(await sut.put("u1", "c1", state(3), 1)).toBe("conflict");
    expect((await sut.get("u1", "c1"))?.v).toBe(2);
  });

  it("CAS conflicts when stored JSON is corrupt", async () => {
    const { sut, data } = setup();
    data.set("sparko:chat2:state:u1:c1", { value: "garbage", ttl: null });
    expect(await sut.put("u1", "c1", state(1), 0)).toBe("conflict");
  });

  it("delete removes the state", async () => {
    const { sut } = setup();
    await sut.put("u1", "c1", state(1), null);
    await sut.delete("u1", "c1");
    expect(await sut.get("u1", "c1")).toBeNull();
    await expect(sut.delete("u1", "c1")).resolves.toBeUndefined();
  });

  it("isolates users sharing a conversationId", async () => {
    const { sut } = setup();
    await sut.put("alice", "c1", state(1, "alice"), null);
    expect(await sut.get("bob", "c1")).toBeNull();
    expect(await sut.put("bob", "c1", state(1, "bob"), null)).toBe("ok");
    expect((await sut.get("alice", "c1"))?.summary).toBe("alice");
    expect((await sut.get("bob", "c1"))?.summary).toBe("bob");
  });

  it("propagates StoreError on HTTP 500", async () => {
    const { sut } = setup({ status: 500 });
    await expect(sut.get("u1", "c1")).rejects.toBeInstanceOf(StoreError);
    await expect(sut.put("u1", "c1", state(1), null)).rejects.toBeInstanceOf(StoreError);
    await expect(sut.delete("u1", "c1")).rejects.toBeInstanceOf(StoreError);
  });
});

describe("chat2Store / selectSessionStore", () => {
  const creds = { UPSTASH_REDIS_REST_URL: "https://fake.upstash.test", UPSTASH_REDIS_REST_TOKEN: "t" };
  const keyOf = (env: Record<string, string | undefined>) => chat2Store(env)!.key("state", "u", "c");

  it("is null without credentials", () => {
    expect(chat2Store({})).toBeNull();
  });

  it("defaults to the chat2 prefix", () => {
    expect(CHAT2_PREFIX).toBe("sparko:chat2:");
    expect(keyOf(creds)).toBe("sparko:chat2:state:u:c");
  });

  it("accepts a prefix override", () => {
    expect(keyOf({ ...creds, CHAT_V2_STORE_PREFIX: "test:chat2:" })).toBe("test:chat2:state:u:c");
  });

  it("rejects production sparko:v2: and prefixes without trailing colon", () => {
    expect(keyOf({ ...creds, CHAT_V2_STORE_PREFIX: "sparko:v2:" })).toBe("sparko:chat2:state:u:c");
    expect(keyOf({ ...creds, CHAT_V2_STORE_PREFIX: "sparko:v2:x:" })).toBe("sparko:chat2:state:u:c");
    expect(keyOf({ ...creds, CHAT_V2_STORE_PREFIX: "nocolon" })).toBe("sparko:chat2:state:u:c");
  });

  it("selectSessionStore: in-memory without creds, Upstash with", () => {
    expect(selectSessionStore({})).toBeInstanceOf(InMemorySessionStore);
    expect(selectSessionStore(creds)).toBeInstanceOf(UpstashSessionStore);
  });
});
