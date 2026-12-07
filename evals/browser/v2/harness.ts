/**
 * S7 real-application browser harness orchestrator (Lead 5).
 *
 *   npx tsx evals/browser/v2/harness.ts [--dry] [--skip-build] [--grep RE] [--project mobile-390|desktop-1440] [--out DIR] [--budget-usd N]
 *
 * OFFLINE by default: the server starts with a blank ANTHROPIC_API_KEY, so every turn is answered by the deterministic
 * fallback and no model is ever called. The real provider is used only when SPARKO_PAID_API=1 AND --budget-usd is a
 * positive number; any other attempt to go live aborts with exit code 2. This harness never sets SPARKO_PAID_API.
 *
 * Ports: 3210 (next start) and 3211 (in-process TEST-ONLY fake Upstash). Nothing else is opened, nothing leaves
 * localhost. Accounts, sessions and quotas live in the fake store and vanish with the process.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "@playwright/test";
import { createStore } from "../../../src/lib/auth/store";
import { provisionAccount } from "../../../tests/e2e/auth-credentials";
import { FAKE_TOKEN, startFakeUpstash } from "../../../tests/support/fake-upstash";
import { CONVERSATIONS } from "./conversations";

const PORT = 3210;
const STORE_PORT = 3211;
const BASE = `http://localhost:${PORT}`;
const STORE_URL = `http://127.0.0.1:${STORE_PORT}`;
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const CONFIG = "evals/browser/v2/playwright.config.ts";
const SCORER_VERSION = "browser-v2/1";
const PREFIX = "s7l5-";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const DRY = flag("dry");

// ---------------------------------------------------------------- paid-mode gate
const budgetArg = arg("budget-usd");
const budget = Number(budgetArg);
const paidFlag = process.env.SPARKO_PAID_API === "1";
const budgetOk = budgetArg !== undefined && Number.isFinite(budget) && budget > 0;
const LIVE = paidFlag && budgetOk;
if (!DRY && (paidFlag || budgetArg !== undefined) && !LIVE) {
  console.error(
    "[browser-v2] refusing to run live: the real provider needs BOTH SPARKO_PAID_API=1 in the environment AND --budget-usd <positive number>. " +
      "Offline (deterministic fallback, no model call) is the default; omit both to run offline.",
  );
  process.exit(2);
}

const STAMP = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
const DEFAULT_OUT = "C:/Users/Maj/sparko-wt/handover/s7/logs/lead5-browser";
const OUT = resolve(arg("out") ?? join(DEFAULT_OUT, STAMP));
{
  const rel = relative(ROOT, OUT);
  if (rel === "" || (!rel.startsWith("..") && !rel.includes(`:`) && !rel.startsWith(sep))) {
    console.error(`[browser-v2] refusing --out inside the repository worktree: ${OUT}`);
    process.exit(2);
  }
}

const children: ChildProcess[] = [];
let spent = 0;
let fatal: string | null = null;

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
process.on("exit", killAll);

const file = (name: string) => join(OUT, name);

function childEnv(over: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...over };
  delete env.NEXT_PUBLIC_SPARKO_DEMO_DATE; // real-date build and server: never rewind the clock
  return env;
}

function build() {
  const log = file("build.log");
  console.log(`[browser-v2] npm run build (real date) -> ${log}`);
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
    // Every store, auth and provider variable is set explicitly, so a stray .env could never leak in.
    UPSTASH_REDIS_REST_URL: STORE_URL,
    UPSTASH_REDIS_REST_TOKEN: FAKE_TOKEN,
    KV_REST_API_URL: "",
    KV_REST_API_TOKEN: "",
    KV_URL: "",
    REDIS_URL: "",
    SPARKO_STORE_PREFIX: PREFIX,
    SPARKO_AUTH_SECRET: randomBytes(32).toString("hex"),
    CHAT_V2_MODE: "internal",
    CHAT_V2_INTERNAL: user,
    CHAT_V2_ALLOWLIST: "",
    CHAT_V2_ENABLED: "",
    CHAT_V2_STORE_PREFIX: `${PREFIX}chat2:`,
    CHAT_BURST_LIMIT: "500",
    CHAT_V2_DAILY_USER_LIMIT: "2000",
    CHAT_V2_DAILY_GLOBAL_LIMIT: "5000",
    ...(LIVE ? {} : { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "" }),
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
      const cost = Number(m[1]);
      spent += cost;
      if (!LIVE && cost > 0 && !fatal) {
        fatal = `offline run saw a paid model call (cost=$${cost}); aborting`;
        console.error(`[browser-v2] ${fatal}`);
        killAll();
      } else if (LIVE && spent > budget && !fatal) {
        fatal = `budget exceeded: $${spent.toFixed(4)} > $${budget}`;
        console.error(`[browser-v2] ${fatal}; stopping`);
        killAll();
      }
    }
  };
  c.stdout!.on("data", onData);
  c.stderr!.on("data", onData);
  return c;
}

function lastDoneMode(body: string): { mode: string | null; error: string | null } {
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
  if (!user.startsWith(PREFIX)) throw new Error(`refusing: disposable usernames must start with ${PREFIX}`);
  if (new URL(STORE_URL).hostname !== "127.0.0.1") throw new Error("refusing: provisioning only against the local fake store");
  const store = createStore({ url: STORE_URL, token: FAKE_TOKEN, prefix: PREFIX });
  const acct = await provisionAccount(store, user, "reviewer");
  const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { "x-forwarded-for": "10.99.7.1" } });
  try {
    const link = await ctx.get(`/aktivacija?token=${acct.token}`, { maxRedirects: 0 });
    if (link.status() !== 307) throw new Error(`activation: HTTP ${link.status()}`);
    const res = await ctx.post("/api/auth/login", { data: { identifier: user, password: acct.password, next: "/domov" } });
    if (res.status() !== 200) throw new Error(`login: HTTP ${res.status()}`);
    const probe = (await (await ctx.get("/api/chat/v2")).json()) as { engine?: string };
    if (probe.engine !== "v2") throw new Error(`engine probe says ${probe.engine ?? "nothing"}, expected v2`);
    const pre = await ctx.post("/api/chat/v2", { data: { conversationId: "s7l5-preflight", turnId: "t0", text: "Koliko stane mleko?", history: [] }, timeout: 120_000 });
    const sse = lastDoneMode(await pre.text());
    const want = LIVE ? "live" : "fallback";
    if (pre.status() !== 200 || sse.mode !== want || sse.error) throw new Error(`preflight: HTTP ${pre.status()} mode=${sse.mode} error=${sse.error}, expected done mode "${want}"`);
    return await ctx.storageState();
  } finally {
    await ctx.dispose();
  }
}

function playwrightArgs(extra: string[]): string[] {
  const args = [join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", CONFIG, ...extra];
  const grep = arg("grep");
  const project = arg("project");
  if (grep) args.push("--grep", grep);
  if (project) args.push("--project", project);
  return args;
}

function runPlaywright(state: unknown): Promise<number> {
  const env = childEnv({
    S7_V2_BASE_URL: BASE,
    S7_V2_STATE: Buffer.from(JSON.stringify(state)).toString("base64"),
    S7_V2_ARTIFACTS: file("artifacts"),
    S7_V2_TRANSCRIPTS: file("transcripts.jsonl"),
    S7_V2_OFFLINE: LIVE ? "0" : "1",
    PLAYWRIGHT_JSON_OUTPUT_NAME: file("report.json"),
    ANTHROPIC_API_KEY: "", // the test runner never needs a provider key
  });
  const log = createWriteStream(file("playwright.log"));
  console.log(`[browser-v2] playwright -> ${file("playwright.log")}`);
  const c = spawn(process.execPath, playwrightArgs(["--reporter=list,json"]), { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(c);
  c.stdout!.on("data", (b: Buffer) => log.write(b));
  c.stderr!.on("data", (b: Buffer) => log.write(b));
  return new Promise((res) => c.on("exit", (code) => res(code ?? 1)));
}

// ---------------------------------------------------------------- provenance + summary
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const git = (...a: string[]) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8" }).stdout?.trim() ?? "";

function meta(startedAt: string) {
  return {
    gitSha: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain").length > 0,
    datasetSha256: sha256(join(ROOT, "src/data/catalog.json")),
    casesSha256: sha256(join(HERE, "conversations.ts")),
    scorerVersion: SCORER_VERSION,
    engine: { pipeline: process.env.CHAT_V2_PIPELINE ?? "legacy", model: LIVE ? (process.env.CHAT_V2_MODEL ?? "(provider default)") : null, mode: LIVE ? "live" : "fallback" },
    clockPolicy: "server-real-clock",
    reps: 1,
    startedAt,
    usd: Number(spent.toFixed(5)),
  };
}

type PwResult = { status: string; duration: number; errors?: { message?: string }[]; annotations?: { type: string; description?: string }[] };
type PwTest = { projectName: string; annotations?: { type: string; description?: string }[]; results: PwResult[] };
type PwSpec = { title: string; tests: PwTest[] };
type PwSuite = { specs?: PwSpec[]; suites?: PwSuite[] };
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

type Row = { id: string; project: string; status: string; ms: number; error: string | null; notes: string[] };

function summarize(startedAt: string, exitCode: number | null, setupError: string | null) {
  const rows: Row[] = [];
  if (existsSync(file("report.json"))) {
    const rep = JSON.parse(readFileSync(file("report.json"), "utf8")) as { suites: PwSuite[] };
    const walk = (s: PwSuite) => {
      for (const spec of s.specs ?? [])
        for (const t of spec.tests) {
          const r = t.results[t.results.length - 1];
          if (!r) continue;
          const notes = [...(t.annotations ?? []), ...(r.annotations ?? [])].filter((a) => a.type === "s7-note" && a.description).map((a) => a.description!);
          rows.push({
            id: spec.title.split(" ")[0],
            project: t.projectName,
            status: r.status,
            ms: r.duration,
            error: r.errors?.[0]?.message ? strip(r.errors[0].message).split("\n").slice(0, 3).join(" | ").slice(0, 300) : null,
            notes: [...new Set(notes)],
          });
        }
      for (const sub of s.suites ?? []) walk(sub);
    };
    rep.suites.forEach(walk);
  }
  // Transcript sanity: offline must never have produced a live done.
  let turns = 0;
  let liveTurns = 0;
  if (existsSync(file("transcripts.jsonl"))) {
    for (const l of readFileSync(file("transcripts.jsonl"), "utf8").split("\n").filter(Boolean)) {
      turns++;
      const ev = (JSON.parse(l) as { events: { type: string; mode?: string }[] }).events;
      if (ev.some((e) => e.type === "done" && e.mode === "live")) liveTurns++;
    }
  }
  if (!LIVE && liveTurns > 0 && !fatal) fatal = `FATAL: ${liveTurns} live done events in an offline run`;
  const projects = [...new Set(rows.map((r) => r.project))];
  const per = Object.fromEntries(
    projects.map((p) => [
      p,
      {
        run: rows.filter((r) => r.project === p && r.status !== "skipped").length,
        passed: rows.filter((r) => r.project === p && r.status === "passed").length,
        failed: rows.filter((r) => r.project === p && r.status !== "passed" && r.status !== "skipped").length,
      },
    ]),
  );
  const summary = {
    meta: meta(startedAt),
    stamp: STAMP,
    exitCode,
    setupError,
    fatal,
    conversationsDefined: CONVERSATIONS.length,
    multiTurnShare: Number((CONVERSATIONS.filter((c) => c.turns.length > 1).length / CONVERSATIONS.length).toFixed(3)),
    tests: rows.length,
    turns,
    liveTurns,
    perProject: per,
    results: rows,
    failures: rows.filter((r) => r.status !== "passed" && r.status !== "skipped"),
  };
  writeFileSync(file("summary.json"), JSON.stringify(summary, null, 2));
  const md = [
    `# Chat V2 browser harness (S7 Lead 5) ${STAMP}`,
    "",
    setupError ? `**Setup error:** ${setupError}\n` : "",
    fatal ? `**FATAL:** ${fatal}\n` : "",
    `- provenance: git ${summary.meta.gitSha.slice(0, 10)}${summary.meta.dirty ? " (dirty)" : ""}, dataset ${summary.meta.datasetSha256.slice(0, 12)}, cases ${summary.meta.casesSha256.slice(0, 12)}, scorer ${SCORER_VERSION}`,
    `- engine: pipeline ${summary.meta.engine.pipeline}, mode ${summary.meta.engine.mode}, model ${summary.meta.engine.model ?? "none"}, usd ${summary.meta.usd}`,
    `- conversations defined: ${summary.conversationsDefined} (multi-turn share ${(summary.multiTurnShare * 100).toFixed(0)} %); tests run: ${rows.length}; turns recorded: ${turns}; live done events: ${liveTurns}`,
    ...projects.map((p) => `- ${p}: ${per[p].passed}/${per[p].run} passed, ${per[p].failed} failed`),
    "",
    summary.failures.length ? "## Failures\n" + summary.failures.map((f) => `- [${f.project}] ${f.id}: ${f.error ?? f.status}`).join("\n") : "No failures.",
    "",
    "## Per conversation",
    ...rows.map((r) => `- [${r.project}] ${r.id}: ${r.status} (${r.ms} ms)${r.notes.length ? ` notes: ${r.notes.join("; ")}` : ""}`),
    "",
  ].join("\n");
  writeFileSync(file("summary.md"), md);
  console.log(md.split("\n").slice(0, 14).join("\n"));
  console.log(`[browser-v2] out: ${OUT}`);
  return summary;
}

/** --dry: lists the Playwright tests of the real run; no build, server, store or provider is started. */
function dryRun(): never {
  const r = spawnSync(process.execPath, playwrightArgs(["--list"]), { cwd: ROOT, env: childEnv({ ANTHROPIC_API_KEY: "" }), encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const m = /Total:\s+(\d+)\s+tests?/.exec(out);
  const n = m ? Number(m[1]) : 0;
  const perProject = out.split(/\r?\n/).reduce<Record<string, number>>((acc, l) => {
    const p = /^\s*\[([\w-]+)\]\s+›/.exec(l);
    if (p) acc[p[1]] = (acc[p[1]] ?? 0) + 1;
    return acc;
  }, {});
  const filtered = !!(arg("grep") || arg("project"));
  console.log(out.split(/\r?\n/).filter((l) => /^\s*\[/.test(l)).join("\n"));
  console.log(`[browser-v2] DRY: ${n} tests listed ${JSON.stringify(perProject)}; ${CONVERSATIONS.length} conversations; no build, server, store or provider started; $0`);
  const ok = r.status === 0 && n > 0 && (filtered || n >= 100);
  if (!ok) console.error(`[browser-v2] DRY failed: exit ${r.status}, listed ${n}${filtered ? "" : " (need >= 100)"}\n${out.slice(-2000)}`);
  process.exit(ok ? 0 : 1);
}

async function main() {
  if (DRY) dryRun();
  mkdirSync(OUT, { recursive: true });
  appendFileSync(file("transcripts.jsonl"), "");
  const startedAt = new Date().toISOString();
  console.log(`[browser-v2] ${LIVE ? `LIVE (paid) budget $${budget}` : "OFFLINE (deterministic fallback, no model call)"}; out ${OUT}`);
  let setupError: string | null = null;
  let code: number | null = null;
  const fake = await startFakeUpstash(STORE_PORT, FAKE_TOKEN);
  try {
    if (await up(BASE)) throw new Error(`port ${PORT} is already in use`);
    if (!flag("skip-build")) build();
    else if (!existsSync(join(ROOT, ".next/BUILD_ID"))) throw new Error("--skip-build but no .next build");
    const user = `${PREFIX}disp-${STAMP.replace("-", "")}${randomBytes(2).toString("hex")}`.toLowerCase();
    const server = startServer(user);
    const t0 = Date.now();
    while (!(await up(BASE))) {
      if (server.exitCode !== null) throw new Error(`server exited (${server.exitCode}); see ${file("server.log")}`);
      if (Date.now() - t0 > 120_000) throw new Error("server did not start in 120 s");
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(`[browser-v2] server up on ${PORT}; disposable reviewer ${user}`);
    const state = await signIn(user);
    console.log(`[browser-v2] signed in, engine v2, preflight done mode ${LIVE ? "live" : "fallback"}`);
    code = await runPlaywright(state);
  } catch (e) {
    setupError = (e as Error).message;
    console.error(`[browser-v2] ${setupError}`);
  } finally {
    killAll();
    await new Promise<void>((r) => fake.server.close(() => r()));
  }
  const s = summarize(startedAt, code, setupError);
  process.exit(setupError || fatal || s.tests === 0 || s.failures.length > 0 ? 1 : 0);
}

void main();
