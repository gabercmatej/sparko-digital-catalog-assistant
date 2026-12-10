/**
 * S9 A3-02 (Lead 3): with personalization OFF every /api/personalization handler answers 404 ("disabled") before
 * the origin check, the session or the store, EXCEPT the root DELETE (erase-all must keep working while OFF).
 *
 * Unlike tests/unit/lead4-flag-off.test.ts (which lists the four route modules by hand), the routes are DISCOVERED:
 * every route.ts under src/app/api/personalization and every HTTP method it exports. A new route or method is
 * covered automatically and must be gated, or this test fails. Nothing is enabled outside the test process; the
 * store is the in-memory fake (no network, no model).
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
      return { sid: "s", slot: 0, account: { id: "acc-a302", username: "t", role: "reviewer" } };
    },
    storeUnavailableResponse: () => Response.json({ code: "store_unavailable" }, { status: 503 }),
    rejectUnauthenticated: async () => null,
    getSession: async () => ({ account: { id: "acc-a302", username: "t", role: "reviewer" } }),
  };
});

const API_DIR = join(process.cwd(), "src", "app", "api", "personalization");
const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
type Handler = (req: Request, ctx?: unknown) => Promise<Response>;

/** Route files on disk, as "/api/personalization/..." URL paths keyed to their absolute file. */
function routeFilesOnDisk(): { file: string; urlPath: string }[] {
  const out: { file: string; urlPath: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/^route\.(ts|tsx|js|mjs)$/.test(name)) {
        const rel = relative(API_DIR, dir).split(sep).filter(Boolean).map((s) => s.replace(/^\[(.+)\]$/, "category:kava"));
        out.push({ file: full, urlPath: ["/api/personalization", ...rel].join("/") });
      }
    }
  };
  walk(API_DIR);
  return out.sort((a, b) => a.urlPath.localeCompare(b.urlPath));
}

// Vite's glob import resolves the same files at transform time; the test below proves both lists agree.
const globbed = import.meta.glob<Record<string, unknown>>("../../src/app/api/personalization/**/route.{ts,tsx,js,mjs}");

async function loadRoutes() {
  const disk = routeFilesOnDisk();
  const routes: { urlPath: string; method: string; handler: Handler }[] = [];
  for (const { file, urlPath } of disk) {
    const key = Object.keys(globbed).find((k) => join(process.cwd(), k.replace(/^(\.\.\/)+/, "")) === file);
    expect(key, `glob import is missing ${file}`).toBeDefined();
    const mod = await globbed[key!]();
    for (const m of HTTP_METHODS) if (typeof mod[m] === "function") routes.push({ urlPath, method: m, handler: mod[m] as Handler });
  }
  return routes;
}

const ROUTES = await loadRoutes();
const isRootDelete = (r: { urlPath: string; method: string }) => r.urlPath === "/api/personalization" && r.method === "DELETE";
const GATED = ROUTES.filter((r) => !isRootDelete(r));

const HOST = "sparko.test";
/** Every value the flag reader treats as OFF, including typos and spacing (src/lib/personalization/flag.ts). */
const OFF_VALUES: [string, string | undefined][] = [
  ["unset", undefined], ["empty", ""], ["off", "off"], ["OFF", "OFF"], ["0", "0"], ["false", "false"], ["no", "no"],
  ["enabled", "enabled"], ["y", "y"], ["on-ish", "on1"],
];

let redis: FakeRedis;
let commands: string[][];
let fetchSpy: ReturnType<typeof vi.fn>;
let prefixSeq = 0;

function setFlag(v: string | undefined) {
  vi.stubEnv("NEXT_PUBLIC_SPARKO_PERSONALIZATION", v ?? "");
  if (v === undefined) delete process.env.NEXT_PUBLIC_SPARKO_PERSONALIZATION;
}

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
  vi.stubEnv("SPARKO_STORE_PREFIX", `a302_${++prefixSeq}:`);
}

function req(path: string, method: string, opts: { crossSite?: boolean } = {}) {
  const origin = opts.crossSite ? "https://evil.example" : `https://${HOST}`;
  const hasBody = !["GET", "HEAD", "DELETE", "OPTIONS"].includes(method);
  return new Request(`https://${HOST}${path}`, {
    method,
    headers: { host: HOST, origin, "content-type": "application/json", ...(opts.crossSite ? { "sec-fetch-site": "cross-site" } : {}) },
    body: hasBody ? JSON.stringify({ enabled: true, events: [], surface: "home", savedProductIds: [], polarity: "dislike" }) : undefined,
  });
}
const ctx = { params: Promise.resolve({ key: "category:kava" }) };

beforeEach(() => {
  installFakeUpstash();
  state.sessionCalls = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("route discovery", () => {
  it("finds the personalization handlers on disk (non-vacuous) and the root DELETE is the only exemption", () => {
    expect(ROUTES.length).toBeGreaterThanOrEqual(6);
    expect(ROUTES.filter(isRootDelete)).toHaveLength(1);
    expect(GATED.length).toBe(ROUTES.length - 1);
  });
});

describe.each(OFF_VALUES)("flag %s", (_label, value) => {
  beforeEach(() => setFlag(value));

  it("every discovered handler except the root DELETE answers 404 disabled; no session, origin or store work", async () => {
    for (const r of GATED) {
      for (const crossSite of [false, true]) {
        const res = await r.handler(req(r.urlPath, r.method, { crossSite }), ctx);
        expect(res.status, `${r.method} ${r.urlPath} crossSite=${crossSite}`).toBe(404);
        expect((await res.json()).code, `${r.method} ${r.urlPath}`).toBe("disabled");
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(state.sessionCalls).toBe(0);
    expect(commands).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the root DELETE still erases (200, DEL only) and still refuses a cross-site request (403, not 404)", async () => {
    const del = ROUTES.find(isRootDelete)!;
    const cross = await del.handler(req(del.urlPath, "DELETE", { crossSite: true }), ctx);
    expect(cross.status).toBe(403);
    expect(state.sessionCalls).toBe(0);
    const ok = await del.handler(req(del.urlPath, "DELETE"), ctx);
    expect(ok.status).toBe(200);
    expect(state.sessionCalls).toBe(1);
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) expect(["DEL", "UNLINK"]).toContain(c[0].toUpperCase());
  });
});

describe("positive control (flag on, test process only)", () => {
  it("the same handlers do NOT answer 404 disabled, so the OFF assertions are meaningful", async () => {
    setFlag("on");
    for (const r of GATED) {
      const res = await r.handler(req(r.urlPath, r.method), ctx);
      const body = res.headers.get("content-type")?.includes("json") ? await res.json() : {};
      expect(body.code, `${r.method} ${r.urlPath}`).not.toBe("disabled");
    }
    expect(state.sessionCalls).toBe(GATED.length);
  });
});

describe("static: every handler calls guard() first; only the root DELETE uses allowWhenOff", () => {
  const files = routeFilesOnDisk();

  it.each(files.map((f) => [f.urlPath, f.file]))("%s", (urlPath, file) => {
    const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    const handlers = [...text.matchAll(/export\s+(?:async\s+)?function\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s*\([^)]*\)[^{]*\{\s*([^\n]*)/g)];
    expect(handlers.length).toBeGreaterThan(0);
    // No handler exported any other way (const arrow, re-export) that would escape the check above.
    expect(text).not.toMatch(/export\s+(const|let|var)\s+(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b/);
    expect(text).not.toMatch(/export\s*\{[^}]*\b(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b[^}]*\}/);
    for (const [, method, firstLine] of handlers) {
      expect(firstLine, `${method} ${urlPath}`).toMatch(/^const g = await guard\(request(, \{ allowWhenOff: true \})?\);$/);
      const exempt = firstLine.includes("allowWhenOff");
      expect(exempt, `${method} ${urlPath} allowWhenOff`).toBe(urlPath === "/api/personalization" && method === "DELETE");
    }
  });

  it("the guard checks the switch before origin, session and body", () => {
    const http = readFileSync(join(process.cwd(), "src/lib/personalization/http.ts"), "utf8");
    const body = http.slice(http.indexOf("export async function guard"));
    const at = (s: string) => body.indexOf(s);
    expect(at("isPersonalizationAvailable()")).toBeGreaterThan(0);
    expect(at("isPersonalizationAvailable()")).toBeLessThan(at("requireSameOrigin("));
    expect(at("requireSameOrigin(")).toBeLessThan(at("getSessionState("));
  });
});
