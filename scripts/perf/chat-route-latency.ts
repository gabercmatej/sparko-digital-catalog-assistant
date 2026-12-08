/**
 * R4 (S7) offline latency probe of POST /api/chat/v2 against a local production build (`next start`).
 * No model key (ANTHROPIC_API_KEY="", SPARKO_PAID_API=""), fake Upstash only.
 * Usage: E2E_PORT=3310 npx tsx scripts/perf/chat-route-latency.ts <legacy|core> [coldRuns=3] [warm=100]
 * Needs a finished `npm run build`. Starts and stops its own fake store + server per cold run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { E2E_ADMIN, E2E_ADMIN_PASSWORD, E2E_SECRET, E2E_UPSTASH_PORT, E2E_UPSTASH_TOKEN, E2E_STORE_PREFIX, E2E_UPSTASH_URL, e2eStore, provisionAccount } from "../../tests/e2e/auth-credentials";

const pipeline = process.argv[2] === "core" ? "core" : "legacy";
const coldRuns = Number(process.argv[3] ?? 3);
const warmN = Number(process.argv[4] ?? 100);
const PORT = Number(process.env.E2E_PORT ?? 3310);
const BASE = `http://127.0.0.1:${PORT}`;
const QUERIES = ["mleko", "limone 500 g", "maslo 250 g", "krompir 2,5 kg", "jogurt", "kava", "piščančje prsi", "olivno olje", "banane", "sir gauda", "kruh", "jajca", "moka", "sladkor", "testenine", "riž", "paradižnik", "čokolada", "pivo", "sok pomaranča", "smetana za kuhanje", "tuna v olju", "šunka", "jabolka", "voda 1,5 l"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
let seq = 0;
const id = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

function start(cmd: string, args: string[], env: Record<string, string>, tag: string, errs: string[]): ChildProcess {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, shell: true, stdio: ["ignore", "pipe", "pipe"] });
  const onData = (b: Buffer) => { for (const l of b.toString().split(/\r?\n/)) if (/anthropic|fetch failed|error/i.test(l)) errs.push(`[${tag}] ${l}`); };
  p.stdout!.on("data", onData); p.stderr!.on("data", onData);
  return p;
}
async function waitUp(url: string, ms = 60000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { await fetch(url); return; } catch { await sleep(300); } }
  throw new Error(`not up: ${url}`);
}
function killTree(p: ChildProcess) { if (p.pid) spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" }); }

async function chat(cookie: string, text: string) {
  const t0 = now();
  const res = await fetch(`${BASE}/api/chat/v2`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie },
    body: JSON.stringify({ conversationId: id("c"), turnId: id("t"), text, history: [], savedProductIds: [], spPlus: null }),
  });
  const tHeaders = now() - t0;
  const reader = res.body!.getReader();
  let tFirst = -1, buf = "";
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (tFirst < 0) tFirst = now() - t0;
    buf += dec.decode(value, { stream: true });
  }
  const total = now() - t0;
  const hasDone = /event:\s*done\b|"type"\s*:\s*"done"/.test(buf);
  return { status: res.status, tHeaders, tFirst, total, hasDone, pipe: res.headers.get("x-sparko-pipeline"), buf };
}

const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const f = (n: number) => n.toFixed(1);

async function session(run: number) {
  const errs: string[] = [];
  const fake = start("npx", ["tsx", "tests/support/fake-upstash-server.ts"], { E2E_UPSTASH_PORT: String(E2E_UPSTASH_PORT), E2E_UPSTASH_TOKEN }, "fake", errs);
  await waitUp(E2E_UPSTASH_URL);
  const store = e2eStore();
  await store.run("FLUSHALL");
  await provisionAccount(store, E2E_ADMIN, "admin", E2E_ADMIN_PASSWORD);
  const app = start("npx", ["next", "start", "-p", String(PORT)], {
    ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "", NODE_ENV: "production", SPARKO_TEST_NOW: "2026-12-09", SPARKO_TEST_CLOCK: "1",
    CHAT_BURST_LIMIT: "1000", UPSTASH_REDIS_REST_URL: E2E_UPSTASH_URL, UPSTASH_REDIS_REST_TOKEN: E2E_UPSTASH_TOKEN,
    SPARKO_STORE_PREFIX: E2E_STORE_PREFIX, SPARKO_AUTH_SECRET: E2E_SECRET, CHAT_V2_MODE: "all", CHAT_V2_PIPELINE: pipeline,
    CHAT_V2_INTERNAL: "", CHAT_V2_ALLOWLIST: "", CHAT_V2_ENABLED: "",
  }, "next", errs);
  try {
    await waitUp(BASE);
    const lr = await fetch(`${BASE}/api/auth/login`, {
      method: "POST", headers: { "content-type": "application/json", origin: BASE, "x-forwarded-for": "10.99.0.1" },
      body: JSON.stringify({ identifier: E2E_ADMIN, password: E2E_ADMIN_PASSWORD, next: "/domov" }),
    });
    if (lr.status !== 200) throw new Error(`login ${lr.status} ${await lr.text()}`);
    const cookie = lr.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const cold = await chat(cookie, QUERIES[0]);
    console.log(`[${pipeline}] cold#${run}: status=${cold.status} headers=${f(cold.tHeaders)}ms ttfb=${f(cold.tFirst)}ms done=${f(cold.total)}ms hasDone=${cold.hasDone} pipe=${cold.pipe}`);
    if (run === 1) console.log(`[${pipeline}] sample SSE (first 300): ${cold.buf.slice(0, 300).replace(/\n/g, "\n")}`);
    if (run === 1 && warmN > 0) {
      const tot: number[] = [], ttfb: number[] = [], st: Record<string, number> = {}; let noDone = 0; const pipes: Record<string, number> = {};
      for (let i = 0; i < warmN; i++) {
        const r = await chat(cookie, QUERIES[i % QUERIES.length]);
        tot.push(r.total); ttfb.push(r.tFirst); st[r.status] = (st[r.status] ?? 0) + 1; if (!r.hasDone) noDone++;
        pipes[String(r.pipe)] = (pipes[String(r.pipe)] ?? 0) + 1;
      }
      console.log(`[${pipeline}] warm n=${warmN} total ms p50=${f(pct(tot, 50))} p95=${f(pct(tot, 95))} max=${f(Math.max(...tot))} | ttfb p50=${f(pct(ttfb, 50))} p95=${f(pct(ttfb, 95))} max=${f(Math.max(...ttfb))}`);
      console.log(`[${pipeline}] warm status=${JSON.stringify(st)} responsesWithoutDone=${noDone} X-Sparko-Pipeline=${JSON.stringify(pipes)}`);
    }
  } finally {
    killTree(app); killTree(fake); await sleep(1500);
    console.log(`[${pipeline}] run${run} suspicious server output lines: ${errs.length}`); for (const e of errs.slice(0, 10)) console.log("  " + e);
  }
}

(async () => {
  for (let r = 1; r <= coldRuns; r++) await session(r);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
