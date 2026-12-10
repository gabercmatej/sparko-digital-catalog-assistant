/**
 * Chat V2 browser harness orchestrator (Quality lead).
 *
 *   SPARKO_PAID_API=1 npx tsx evals/browser/run.ts --budget-usd 1.5 [--grep "c01|c06"] [--project mobile-390] [--skip-build] [--out DIR]
 *   npx tsx evals/browser/run.ts --dry [--grep ...] [--project ...] [--expect N]   # list only: no build/server/spend
 *
 * 1. Builds the real-date production build (NEXT_PUBLIC_SPARKO_DEMO_DATE removed), unless --skip-build.
 * 2. Starts an in-process TEST-ONLY fake Upstash on 127.0.0.1:3213. Accounts, sessions and V2 quotas live there and
 *    vanish with the process: the real store is never touched.
 * 0. S9 A5-02: refuses (exit 2, before any build, store or server) unless SPARKO_PAID_API=1 AND --budget-usd > 0
 *    (openPaidGate, evals/v2/paid.ts).
 * 3. Starts `next start -p 3203` with the REAL provider (ANTHROPIC_API_KEY from the process env only; an absent key is
 *    passed as "" so a .env file can never supply one), CHAT_V2_MODE=internal and a
 *    disposable `s5disp-` reviewer as the only internal user. Auth secret, password and session exist only in memory.
 * 4. Provisions + activates + signs in that reviewer (real flow), checks the engine probe says v2 and that one live
 *    preflight turn streams `done` mode "live".
 * 5. Runs evals/browser/*.spec.ts (Playwright) with the session passed through the environment.
 * 6. Sums `cost=$` from the server's [chat-v2] log lines while it runs and kills everything past --budget-usd.
 * 7. Writes <stamp>-browser.{md,json} (+ server / playwright / build logs, report JSON) to --out.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "@playwright/test";
import { createStore } from "../../src/lib/auth/store";
import { openPaidGate, PaidRefused } from "../v2/paid";
import { provisionAccount } from "../../tests/e2e/auth-credentials";
import { FAKE_TOKEN, startFakeUpstash } from "../../tests/support/fake-upstash";
import type { TurnRecord } from "./chat-v2.spec";

const PORT = 3203;
const STORE_PORT = 3213;
const BASE = `http://localhost:${PORT}`;
const STORE_URL = `http://127.0.0.1:${STORE_PORT}`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const DRY = flag("dry");
/** S9 A5-02: the paid gate runs before anything else (no output dir, build, fake store or server exists yet). */
function paidBudget(): number {
  if (DRY) return 0;
  try {
    return openPaidGate(process.argv.slice(2)).capUsd;
  } catch (e) {
    if (!(e instanceof PaidRefused)) throw e;
    console.error(`[browser] ${e.message}. Nothing built or started, 0 USD spent. Use --dry to list conversations for free.`);
    process.exit(2);
  }
}
const budget = paidBudget();
const OUT = resolve(arg("out") ?? resolve(ROOT, "../handover/logs-s5/evals/browser"));
const STAMP = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
mkdirSync(OUT, { recursive: true });
const file = (suffix: string) => join(OUT, `${STAMP}-${suffix}`);

const children: ChildProcess[] = [];
let spent = 0;
let budgetAborted = false;

function killTree(c: ChildProcess) {
  if (c.pid && c.exitCode === null) spawnSync("taskkill", ["/T", "/F", "/PID", String(c.pid)], { stdio: "ignore" });
}
function killAll() {
  for (const c of children) killTree(c);
}
process.on("SIGINT", () => {
  killAll();
  process.exit(130);
});

function childEnv(over: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...over };
  delete env.NEXT_PUBLIC_SPARKO_DEMO_DATE; // real-date build and server: never rewind the clock
  // S9 A5-02: the key comes from the process env only. An empty value survives Next's .env loading, so a .env file
  // in the checkout can never supply a key.
  if (!env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = "";
  return env;
}

function build() {
  const log = file("build.log");
  console.log(`[browser] npm run build (real date) -> ${log}`);
  const r = spawnSync("npm run build", { cwd: ROOT, env: childEnv({}), shell: true, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  writeFileSync(log, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  if (r.status !== 0) throw new Error(`build failed (exit ${r.status}); see ${log}`);
  const marker = JSON.parse(readFileSync(join(ROOT, ".next/sparko-build.json"), "utf8")) as { kind?: string };
  if (marker.kind !== "real") throw new Error(`expected a real-date build, got ${marker.kind}`);
}

async function up(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

function startServer(user: string): ChildProcess {
  const log = createWriteStream(file("server.log"));
  const env = childEnv({
    NODE_ENV: "production",
    // TEST-ONLY store (in this process). Overrides the real Upstash values that .env would otherwise supply.
    UPSTASH_REDIS_REST_URL: STORE_URL,
    UPSTASH_REDIS_REST_TOKEN: FAKE_TOKEN,
    KV_REST_API_URL: "",
    KV_REST_API_TOKEN: "",
    SPARKO_STORE_PREFIX: "s5b:",
    SPARKO_AUTH_SECRET: randomBytes(32).toString("hex"),
    CHAT_V2_MODE: "internal",
    CHAT_V2_INTERNAL: user,
    CHAT_V2_ALLOWLIST: "",
    CHAT_V2_ENABLED: "",
    CHAT_V2_STORE_PREFIX: "s5b:chat2:",
    CHAT_BURST_LIMIT: "500",
    CHAT_V2_DAILY_USER_LIMIT: "2000",
    CHAT_V2_DAILY_GLOBAL_LIMIT: "5000",
  });
  const c = spawn(process.execPath, [join(ROOT, "node_modules/next/dist/bin/next"), "start", "-p", String(PORT)], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(c);
  let carry = "";
  const onData = (buf: Buffer) => {
    log.write(buf);
    carry += buf.toString("utf8");
    const lines = carry.split("\n");
    carry = lines.pop() ?? "";
    for (const l of lines) {
      const m = /\[chat-v2\].*\bcost=\$([0-9.]+)/.exec(l);
      if (!m) continue;
      spent += Number(m[1]);
      if (spent > budget && !budgetAborted) {
        budgetAborted = true;
        console.error(`[browser] budget exceeded: $${spent.toFixed(4)} > $${budget}; stopping`);
        killAll();
      }
    }
  };
  c.stdout!.on("data", onData);
  c.stderr!.on("data", onData);
  return c;
}

function parseSse(body: string): { mode: string | null; error: string | null } {
  let mode: string | null = null;
  let error: string | null = null;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    try {
      const e = JSON.parse(line.slice(6)) as { type: string; mode?: string; code?: string };
      if (e.type === "done") mode = e.mode ?? null;
      if (e.type === "error") error = e.code ?? "error";
    } catch {
      /* ignore */
    }
  }
  return { mode, error };
}

/** Real activation flow for a disposable reviewer; returns the browser storage state (memory only). */
async function signIn(user: string) {
  if (!user.startsWith("s5disp-")) throw new Error("refusing: disposable usernames must start with s5disp-");
  if (new URL(STORE_URL).hostname !== "127.0.0.1") throw new Error("refusing: provisioning only against the local fake store");
  const store = createStore({ url: STORE_URL, token: FAKE_TOKEN, prefix: "s5b:" });
  const acct = await provisionAccount(store, user, "reviewer");
  const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { "x-forwarded-for": "10.99.3.1" } });
  try {
    const link = await ctx.get(`/aktivacija?token=${acct.token}`, { maxRedirects: 0 });
    if (link.status() !== 307) throw new Error(`activation: HTTP ${link.status()}`);
    const res = await ctx.post("/api/auth/login", { data: { identifier: user, password: acct.password, next: "/domov" } });
    if (res.status() !== 200) throw new Error(`login: HTTP ${res.status()}`);
    const probe = (await (await ctx.get("/api/chat/v2")).json()) as { engine?: string };
    if (probe.engine !== "v2") throw new Error(`engine probe says ${probe.engine ?? "nothing"}, expected v2`);
    const pre = await ctx.post("/api/chat/v2", { data: { conversationId: "s5-preflight", turnId: "t0", text: "Koliko stane mleko?", history: [] }, timeout: 120_000 });
    const sse = parseSse(await pre.text());
    if (pre.status() !== 200 || sse.mode !== "live" || sse.error) throw new Error(`preflight: HTTP ${pre.status()} mode=${sse.mode} error=${sse.error} (provider not live?)`);
    return await ctx.storageState();
  } finally {
    await ctx.dispose();
  }
}

function runPlaywright(state: unknown): Promise<number> {
  const report = file("report.json");
  const args = [join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", "evals/browser/playwright.config.ts", "--reporter=list,json"];
  const grep = arg("grep");
  const project = arg("project");
  if (grep) args.push("--grep", grep);
  if (project) args.push("--project", project);
  const env = childEnv({
    S5_BROWSER_BASE_URL: BASE,
    S5_BROWSER_STATE: Buffer.from(JSON.stringify(state)).toString("base64"),
    S5_BROWSER_ARTIFACTS: file("artifacts"),
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  });
  const log = createWriteStream(file("playwright.log"));
  console.log(`[browser] playwright ${grep ? `--grep "${grep}" ` : ""}${project ? `--project ${project}` : "(all projects)"} -> ${file("playwright.log")}`);
  const c = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(c);
  c.stdout!.on("data", (b: Buffer) => log.write(b));
  c.stderr!.on("data", (b: Buffer) => log.write(b));
  return new Promise((res) => c.on("exit", (code) => res(code ?? 1)));
}

// ---------------------------------------------------------------- summary
type PwResult = { status: string; duration: number; errors?: { message?: string }[]; annotations?: { type: string; description?: string }[] };
type PwTest = { projectName: string; status?: string; annotations?: { type: string; description?: string }[]; results: PwResult[] };
type PwSpec = { title: string; tests: PwTest[] };
type PwSuite = { specs?: PwSpec[]; suites?: PwSuite[] };

const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function summarize(exitCode: number | null, setupError: string | null) {
  const reportFile = file("report.json");
  const convs: { project: string; title: string; status: string; ms: number; error: string | null; turns: TurnRecord[] }[] = [];
  if (existsSync(reportFile)) {
    const rep = JSON.parse(readFileSync(reportFile, "utf8")) as { suites: PwSuite[] };
    const walk = (s: PwSuite) => {
      for (const spec of s.specs ?? [])
        for (const t of spec.tests) {
          const r = t.results[t.results.length - 1];
          if (!r || r.status === "skipped") continue;
          const notes = [...(t.annotations ?? []), ...(r.annotations ?? [])].filter((a) => a.type === "s5-turn" && a.description);
          const turns = [...new Map(notes.map((a) => [a.description!, JSON.parse(a.description!) as TurnRecord])).values()];
          convs.push({ project: t.projectName, title: spec.title, status: r.status, ms: r.duration, error: r.errors?.[0]?.message ? strip(r.errors[0].message).split("\n")[0].slice(0, 200) : null, turns });
        }
      for (const sub of s.suites ?? []) walk(sub);
    };
    rep.suites.forEach(walk);
  }
  const turns = convs.flatMap((c) => c.turns);
  const lat = turns.map((t) => t.latencyMs).filter((x): x is number => x != null);
  const projects = [...new Set(convs.map((c) => c.project))];
  const s = {
    stamp: STAMP,
    exitCode,
    setupError,
    budgetUsd: budget,
    costUsd: Number(spent.toFixed(5)),
    budgetAborted,
    conversations: convs.length,
    passed: convs.filter((c) => c.status === "passed").length,
    perProject: Object.fromEntries(projects.map((p) => [p, { run: convs.filter((c) => c.project === p).length, passed: convs.filter((c) => c.project === p && c.status === "passed").length }])),
    turns: turns.length,
    v2LiveTurns: turns.filter((t) => t.mode === "live" && t.paths.length === 1 && t.paths[0] === "/api/chat/v2").length,
    v1Posts: turns.reduce((n, t) => n + t.paths.filter((p) => p !== "/api/chat/v2").length, 0),
    fallbackTurns: turns.filter((t) => t.mode === "fallback").length,
    errorTurns: turns.filter((t) => t.error).length,
    latencyMs: { p50: pct(lat, 50), p95: pct(lat, 95) },
    contentMisses: turns.filter((t) => t.contentMiss).map((t) => t.user),
    failures: convs.filter((c) => c.status !== "passed").map((c) => ({ project: c.project, title: c.title, error: c.error })),
  };
  writeFileSync(file("browser.json"), JSON.stringify({ summary: s, conversations: convs }, null, 2));
  const md = [
    `# Chat V2 browser harness ${STAMP}`,
    "",
    setupError ? `**Setup error:** ${setupError}\n` : "",
    `- conversations: ${s.passed}/${s.conversations} passed (${projects.map((p) => `${p} ${s.perProject[p].passed}/${s.perProject[p].run}`).join(", ") || "none"})`,
    `- turns: ${s.turns}; V2 live: ${s.v2LiveTurns}; V1 posts: ${s.v1Posts}; fallback: ${s.fallbackTurns}; error events: ${s.errorTurns}`,
    `- V2 fallback rate: ${s.turns ? ((100 * s.fallbackTurns) / s.turns).toFixed(1) : "-"} % (gate < 3 %); browser conversations gate: >= 30 (${s.conversations})`,
    `- latency p50 ${s.latencyMs.p50 ?? "-"} ms, p95 ${s.latencyMs.p95 ?? "-"} ms`,
    `- cost $${s.costUsd.toFixed(4)} of $${budget}${budgetAborted ? " (BUDGET ABORT)" : ""}`,
    `- content hints missed (not failures): ${s.contentMisses.length ? s.contentMisses.join(" | ") : "none"}`,
    "",
    s.failures.length ? "## Failures\n" + s.failures.map((f) => `- [${f.project}] ${f.title}: ${f.error ?? "?"}`).join("\n") : "No failures.",
    "",
  ].join("\n");
  writeFileSync(file("browser.md"), md);
  console.log(md);
  return s;
}

/**
 * --dry: no build, no server, no store, no provider, no spend. Lists the Playwright conversations the real run would
 * execute (same config, --grep and --project) and checks the expected count (--expect N, default 36 without filters).
 */
function dryRun(): never {
  const args = [join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", "evals/browser/playwright.config.ts", "--list"];
  const grep = arg("grep");
  const project = arg("project");
  if (grep) args.push("--grep", grep);
  if (project) args.push("--project", project);
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: childEnv({ ANTHROPIC_API_KEY: "" }), encoding: "utf8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const m = /Total:\s+(\d+)\s+tests?/.exec(out);
  const n = m ? Number(m[1]) : 0;
  const expected = Number(arg("expect") ?? (grep || project ? NaN : 36));
  const perProject = out.split(/\r?\n/).reduce<Record<string, number>>((acc, l) => {
    const p = /^\s*\[([\w-]+)\]\s+›/.exec(l);
    if (p) acc[p[1]] = (acc[p[1]] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`[browser] DRY: ${n} conversations listed ${JSON.stringify(perProject)}; no build, server, store or provider started; $0`);
  const ok = r.status === 0 && n > 0 && (Number.isNaN(expected) || n === expected);
  if (!ok) console.error(`[browser] DRY failed: exit ${r.status}, listed ${n}${Number.isNaN(expected) ? "" : `, expected ${expected}`}\n${out.slice(-2000)}`);
  process.exit(ok ? 0 : 1);
}

async function main() {
  if (DRY) dryRun();
  let setupError: string | null = null;
  let code: number | null = null;
  const fake = await startFakeUpstash(STORE_PORT, FAKE_TOKEN);
  try {
    if (await up(BASE)) throw new Error(`port ${PORT} is already in use`);
    if (!flag("skip-build")) build();
    else if (!existsSync(join(ROOT, ".next/BUILD_ID"))) throw new Error("--skip-build but no .next build");
    const user = `s5disp-b${STAMP.replace("-", "")}${randomBytes(2).toString("hex")}`.toLowerCase();
    const server = startServer(user);
    const t0 = Date.now();
    while (!(await up(BASE))) {
      if (server.exitCode !== null) throw new Error(`server exited (${server.exitCode}); see ${file("server.log")}`);
      if (Date.now() - t0 > 120_000) throw new Error("server did not start in 120 s");
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`[browser] server up on ${PORT}; disposable reviewer ${user}`);
    const state = await signIn(user);
    console.log(`[browser] signed in, engine v2, preflight live ($${spent.toFixed(4)})`);
    code = await runPlaywright(state);
  } catch (e) {
    setupError = (e as Error).message;
    console.error(`[browser] ${setupError}`);
  } finally {
    killAll();
    await new Promise<void>((r) => fake.server.close(() => r()));
  }
  const s = summarize(code, setupError);
  process.exit(setupError || budgetAborted || s.passed !== s.conversations || s.conversations === 0 ? 1 : 0);
}

main();
