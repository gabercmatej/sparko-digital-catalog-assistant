// Shared mobile/tablet screenshot harness (S8). Proves "mobile/tablet did not change" between a baseline and a candidate build.
//
//   node scripts/qa/screens.mjs capture --out <dir> [--url <base> [--storage-state <file>]] [--label <text>] [--note <text>]
//        [--clock <ISO>] [--dpr 1] [--viewports 390x844,...] [--screens home,chat,...] [--no-selfcheck] [--keep-server]
//   node scripts/qa/screens.mjs compare <baselineDir> <candidateDir> --out <diffDir> [--threshold 0.001] [--tolerance 2]
//
// capture without --url starts the release-suite stack from the existing .next build (NO build): fake Upstash on
// QA_UPSTASH_PORT (3251) + `next start` on QA_PORT (3250), SPARKO_TEST_NOW/SPARKO_TEST_CLOCK=1, no ANTHROPIC_API_KEY (mock
// pipeline), provisions the e2e reviewer like tests/e2e/auth.setup.ts, logs in, captures, and stops everything.
// Layout: <out>/<WxH>/<screen>.png, <out>/meta.json, <out>/_selfcheck/<WxH>/<screen>.png (second, independent pass).
import { spawn, execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium, request as pwRequest } from "@playwright/test";
import { SCREENS, VIEWPORTS, buildReport, indexFiles, parseArgs, reportMarkdown } from "./screens-lib.mjs";

const ROOT = process.cwd();
const PORT = Number(process.env.QA_PORT ?? 3250);
const UPSTASH_PORT = Number(process.env.QA_UPSTASH_PORT ?? PORT + 1);
const DEFAULT_CLOCK = "2026-12-09T10:00:00+01:00";
const LOCALE = "sl-SI";
const TZ = "Europe/Ljubljana";

const listening = (port) =>
  new Promise((resolve) => {
    const s = createConnection({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitPort(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await listening(port)) return;
    await sleep(300);
  }
  throw new Error(`port ${port} did not open within ${ms} ms`);
}
const killTree = (child) => {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  } catch {}
};
/** Fallback after killTree: kill whatever still LISTENS on our two ports (the ports were verified free at start, so it is ours). */
function killListeners(ports) {
  if (process.platform !== "win32") return;
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/.exec(line);
      if (m && ports.includes(Number(m[1]))) execFileSync("taskkill", ["/pid", m[2], "/T", "/F"], { stdio: "ignore" });
    }
  } catch {}
}
const git = (...a) => {
  try {
    return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

// ----------------------------------------------------------------------------------------------- pixel diff (chromium)
/** Pixel-compares two PNG buffers in a canvas. Returns { w, h, changed, total, diffPng } or { sizeMismatch }. */
async function diffPngs(page, a, b, tolerance) {
  return page.evaluate(
    async ({ a, b, tolerance }) => {
      const load = async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { w: c.width, h: c.height, data: ctx.getImageData(0, 0, c.width, c.height) };
      };
      const [A, B] = await Promise.all([load(a), load(b)]);
      if (A.w !== B.w || A.h !== B.h) return { sizeMismatch: true, a: { w: A.w, h: A.h }, b: { w: B.w, h: B.h } };
      const out = new ImageData(A.w, A.h);
      let changed = 0;
      for (let i = 0; i < A.data.data.length; i += 4) {
        const d = A.data.data;
        const e = B.data.data;
        const diff = Math.abs(d[i] - e[i]) > tolerance || Math.abs(d[i + 1] - e[i + 1]) > tolerance || Math.abs(d[i + 2] - e[i + 2]) > tolerance || Math.abs(d[i + 3] - e[i + 3]) > tolerance;
        if (diff) {
          changed++;
          out.data[i] = 255; out.data[i + 1] = 0; out.data[i + 2] = 0; out.data[i + 3] = 255;
        } else {
          const g = Math.round((d[i] + d[i + 1] + d[i + 2]) / 3 * 0.25 + 191); // washed-out baseline for context
          out.data[i] = out.data[i + 1] = out.data[i + 2] = g;
          out.data[i + 3] = 255;
        }
      }
      let diffPng = null;
      if (changed) {
        const c = document.createElement("canvas");
        c.width = A.w;
        c.height = A.h;
        c.getContext("2d").putImageData(out, 0, 0);
        diffPng = c.toDataURL("image/png").split(",")[1];
      }
      return { w: A.w, h: A.h, changed, total: A.w * A.h, diffPng };
    },
    { a: a.toString("base64"), b: b.toString("base64"), tolerance },
  );
}

// ----------------------------------------------------------------------------------------------------------- screens
function loadCatalog() {
  const data = JSON.parse(readFileSync(path.join(ROOT, "src/data/catalog.json"), "utf8"));
  const primary = data.catalogs[0];
  const offerOf = (pid) => data.offers.find((o) => o.productId === pid).id;
  const byPage = new Map();
  for (const pl of data.placements.filter((p) => p.catalogId === primary.id)) {
    const pid = data.offers.find((o) => o.id === pl.offerId).productId;
    const l = byPage.get(pl.pdfPageIndex) ?? [];
    if (!l.includes(pid)) l.push(pid);
    byPage.set(pl.pdfPageIndex, l);
  }
  const saved = [...byPage.keys()].sort((x, y) => x - y).flatMap((i) => byPage.get(i)).slice(0, 3);
  return { primary, saved: saved.map((id, i) => ({ productId: id, offerId: offerOf(id), savedAt: 1_700_000_000_000 + i })) };
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForFunction(() =>
    [...document.images].every((img) => {
      if (img.complete) return true;
      const r = img.getBoundingClientRect();
      const off = r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth;
      return img.loading === "lazy" && off;
    }),
  );
  await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res()))));
  await page.waitForLoadState("networkidle");
}

const visible = (loc) => loc.first().waitFor({ state: "visible", timeout: 20_000 });

function makeScreens(cat) {
  return {
    home: async (page) => {
      await page.goto("/domov");
      await visible(page.locator("[data-testid=home-rail] [data-mini-card]"));
    },
    letak: async (page) => {
      // The first-open swipe hint is a timed overlay: mark it seen so the shot is deterministic.
      await page.addInitScript(() => sessionStorage.setItem("sparko:swipeHintSeen", "1"));
      await page.goto(`/letak?katalog=${encodeURIComponent(cat.primary.id)}&stran=1`);
      await visible(page.locator('[data-testid="leaflet-stage"] > img'));
    },
    chat: async (page) => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.goto("/");
      const input = page.getByPlaceholder("Vprašaj Sparka o katalogu …");
      const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
      await input.waitFor({ state: "visible" });
      await page.waitForLoadState("networkidle"); // hydrated, engine probe settled (an early fill is lost otherwise)
      for (let attempt = 0; attempt < 4; attempt++) {
        await input.fill("Koliko stane zaseka?");
        await input.press("Enter");
        if (await log.locator('[data-role="user"]').first().waitFor({ state: "visible", timeout: 4000 }).then(() => true, () => false)) break;
      }
      await visible(log.locator("[data-product-card]"));
      await page.getByRole("status", { name: "Sparko piše odgovor" }).waitFor({ state: "detached", timeout: 20_000 }).catch(() => {});
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      await page.waitForTimeout(500);
    },
    "moj-katalog-empty": async (page) => {
      await page.goto("/moj-katalog");
      await visible(page.getByRole("heading", { name: "Moj katalog", level: 1 }));
    },
    "moj-katalog-items": async (page) => {
      await page.goto("/");
      await page.waitForFunction(() => !!localStorage.getItem("sparko:v2:session-scope"));
      await page.evaluate(
        (saved) =>
          localStorage.setItem(
            "sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"),
            JSON.stringify({ v: 1, saved, conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: true } }),
          ),
        cat.saved,
      );
      await page.goto("/moj-katalog");
      await page.locator("main ul > li[data-product-id]:not([data-reco-item])").nth(cat.saved.length - 1).waitFor({ state: "visible", timeout: 20_000 });
    },
    "product-sheet": async (page) => {
      await page.goto("/domov");
      await page.locator("[data-testid=home-rail] [data-mini-card] button").first().click();
      await visible(page.getByRole("dialog"));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------- capture
async function startStack(clock) {
  for (const p of [PORT, UPSTASH_PORT]) if (await listening(p)) throw new Error(`port ${p} already in use: stop the leftover server (refusing to share it)`);
  if (!existsSync(path.join(ROOT, ".next/BUILD_ID"))) throw new Error("no .next build in this tree (this harness never builds)");
  const token = randomBytes(16).toString("hex");
  const env = {
    ...process.env,
    ANTHROPIC_API_KEY: "", SPARKO_PAID_API: "", NODE_ENV: "production",
    E2E_PORT: String(PORT), E2E_UPSTASH_PORT: String(UPSTASH_PORT), E2E_UPSTASH_TOKEN: token,
  };
  const procs = [];
  const logs = [];
  const start = (name, args, extra) => {
    const c = spawn(process.execPath, args, { cwd: ROOT, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    c.stdout.on("data", (d) => logs.push(`[${name}] ${d}`));
    c.stderr.on("data", (d) => logs.push(`[${name}] ${d}`));
    procs.push(c);
    return c;
  };
  const stop = () => {
    procs.forEach(killTree);
    killListeners([PORT, UPSTASH_PORT]);
  };
  try {
    start("upstash", ["node_modules/tsx/dist/cli.mjs", "tests/support/fake-upstash-server.ts"]);
    await waitPort(UPSTASH_PORT, 60_000);
    start("next", ["node_modules/next/dist/bin/next", "start", "-p", String(PORT)], {
      SPARKO_TEST_NOW: clock, SPARKO_TEST_CLOCK: "1", CHAT_BURST_LIMIT: "200",
      UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${UPSTASH_PORT}`, UPSTASH_REDIS_REST_TOKEN: token,
      SPARKO_STORE_PREFIX: `e2e:${PORT}:`, SPARKO_AUTH_SECRET: "e2e-test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",
      CHAT_V2_MODE: "internal", CHAT_V2_PIPELINE: "legacy", CHAT_V2_INTERNAL: "e2e-v2-internal", CHAT_V2_ALLOWLIST: "", CHAT_V2_ENABLED: "",
    });
    await waitPort(PORT, 120_000);
    const out = execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/qa/screens-provision.ts"], { cwd: ROOT, env, encoding: "utf8" });
    const acct = JSON.parse(out.trim().split("\n").pop());
    const baseURL = `http://localhost:${PORT}`;
    const api = await pwRequest.newContext({ baseURL, extraHTTPHeaders: { Origin: baseURL, "x-forwarded-for": "10.99.0.1" } });
    const link = await api.get(`/aktivacija?token=${acct.token}`, { maxRedirects: 0 });
    if (link.status() !== 307) throw new Error(`activation returned ${link.status()}`);
    const res = await api.post("/api/auth/login", { data: { identifier: acct.identifier, password: acct.password, next: "/domov" } });
    if (res.status() !== 200) throw new Error(`login returned ${res.status()}`);
    const state = await api.storageState();
    await api.dispose();
    return { baseURL, state, stop, logs, pid: procs.map((p) => p.pid) };
  } catch (e) {
    stop();
    console.error(logs.join("").slice(-2000));
    throw e;
  }
}

async function capture(args) {
  const out = path.resolve(args.out ?? "");
  if (!args.out) throw new Error("capture: --out <dir> is required");
  const clock = args.clock ?? DEFAULT_CLOCK;
  const dpr = Number(args.dpr ?? 1);
  const vps = args.viewports ? VIEWPORTS.filter((v) => args.viewports.split(",").includes(v.name)) : VIEWPORTS;
  const wanted = args.screens ? args.screens.split(",") : SCREENS;
  const selfcheck = !args["no-selfcheck"];
  mkdirSync(out, { recursive: true });

  let stack = null;
  let baseURL = args.url;
  let storageState = args["storage-state"] ? JSON.parse(readFileSync(args["storage-state"], "utf8")) : undefined;
  const t0 = Date.now();
  if (!baseURL) {
    stack = await startStack(clock);
    baseURL = stack.baseURL;
    storageState = stack.state;
  }
  const cat = loadCatalog();
  const screens = makeScreens(cat);
  const browser = await chromium.launch({ args: ["--disable-gpu", "--force-color-profile=srgb", "--disable-lcd-text", "--font-render-hinting=none", "--disable-gpu-rasterization", "--disable-skia-runtime-opts"] });
  const diffPage = await browser.newPage();
  const selfDiff = {};
  const timings = {};
  try {
    for (const vp of vps) {
      for (const name of wanted) {
        const files = [];
        for (const pass of selfcheck ? [1, 2] : [1]) {
          const ctx = await browser.newContext({
            baseURL, storageState, viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: dpr,
            isMobile: true, hasTouch: true, reducedMotion: "reduce", locale: LOCALE, timezoneId: TZ,
            extraHTTPHeaders: { Origin: new URL(baseURL).origin },
          });
          try {
            const page = await ctx.newPage();
            await page.clock.setFixedTime(new Date(clock));
            const s0 = Date.now();
            try {
              await screens[name](page);
            } catch (e) {
              mkdirSync(path.join(out, "_fail"), { recursive: true });
              await page.screenshot({ path: path.join(out, "_fail", `${vp.name}-${name}.png`) }).catch(() => {});
              throw e;
            }
            await settle(page);
            const file = path.join(out, pass === 1 ? "" : "_selfcheck", vp.name, `${name}.png`);
            mkdirSync(path.dirname(file), { recursive: true });
            const shot = () => page.screenshot({ animations: "disabled", caret: "hide", fullPage: false });
            let buf = await shot();
            for (let i = 0; i < 10; i++) { // wait until two consecutive frames are byte-identical
              await page.waitForTimeout(300);
              const next = await shot();
              const same = next.equals(buf);
              buf = next;
              if (same) break;
            }
            writeFileSync(file, buf);
            files.push(buf);
            if (pass === 1) timings[`${vp.name}/${name}`] = Date.now() - s0;
          } finally {
            await ctx.close();
          }
        }
        if (files.length === 2) {
          const d = await diffPngs(diffPage, files[0], files[1], 0);
          selfDiff[`${vp.name}/${name}`] = d.sizeMismatch ? "size-mismatch" : d.changed;
          if (d.diffPng) writeFileSync(path.join(out, "_selfcheck", vp.name, `${name}.diff.png`), Buffer.from(d.diffPng, "base64"));
          console.log(`[screens] ${vp.name}/${name}: self-diff ${selfDiff[`${vp.name}/${name}`]} px (${timings[`${vp.name}/${name}`]} ms)`);
        } else console.log(`[screens] ${vp.name}/${name} captured`);
      }
    }
  } finally {
    await browser.close();
    stack?.stop();
  }
  const sha = git("rev-parse", "HEAD");
  const meta = {
    label: args.label ?? null,
    note: args.note ?? null,
    gitSha: sha,
    gitDirty: (git("status", "--porcelain") ?? "").length > 0,
    mode: stack ? "own-stack" : "external-url",
    url: stack ? `http://localhost:${PORT}` : baseURL,
    serverClock: stack ? clock : null,
    clientClock: clock,
    dpr, locale: LOCALE, timezone: TZ, reducedMotion: "reduce",
    chatMode: stack ? "CHAT_V2_MODE=internal, reviewer on V1 offline pipeline (mock, no ANTHROPIC_API_KEY)" : "unknown (external server)",
    viewports: vps.map((v) => v.name), screens: wanted,
    capturedAt: new Date().toISOString(), captureMs: Date.now() - t0, screenMs: timings, selfDiff,
  };
  writeFileSync(path.join(out, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  const nonzero = Object.entries(selfDiff).filter(([, v]) => v !== 0);
  // Known residual: sub-pixel AA noise (<0.04 % of pixels) on rounded rail-card corners; only larger self-diffs fail the run.
  const bad = nonzero.filter(([k, v]) => {
    const [w, h] = k.split("/")[0].split("x").map(Number);
    return v === "size-mismatch" || v / (w * h * dpr * dpr) > 0.001;
  });
  console.log(`[screens] done in ${meta.captureMs} ms -> ${out}; self-diff nonzero: ${nonzero.length}, above 0.001 ratio: ${bad.length}`);
  return bad.length ? 1 : 0;
}

// ----------------------------------------------------------------------------------------------------------- compare
function listPngs(dir) {
  const rels = [];
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (/^\d+x\d+$/.test(e.name) && !rel) walk(path.join(d, e.name), e.name);
      } else if (e.name.endsWith(".png")) rels.push(rel ? `${rel}/${e.name}` : e.name);
    }
  };
  walk(dir, "");
  return indexFiles(rels);
}

async function compare(args) {
  const [bDir, cDir] = args._.slice(1).map((p) => path.resolve(p));
  if (!bDir || !cDir || !args.out) throw new Error("usage: compare <baselineDir> <candidateDir> --out <diffDir> [--threshold 0.001] [--tolerance 2]");
  const threshold = Number(args.threshold ?? 0.001);
  const tolerance = Number(args.tolerance ?? 2);
  const out = path.resolve(args.out);
  mkdirSync(out, { recursive: true });
  const B = listPngs(bDir);
  const C = listPngs(cDir);
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const entries = [];
  try {
    for (const key of [...new Set([...Object.keys(B), ...Object.keys(C)])]) {
      if (!B[key] || !C[key]) {
        entries.push({ key, baseline: B[key] ? { w: 0, h: 0 } : undefined, candidate: C[key] ? { w: 0, h: 0 } : undefined });
        continue;
      }
      const d = await diffPngs(page, readFileSync(path.join(bDir, B[key])), readFileSync(path.join(cDir, C[key])), tolerance);
      if (d.sizeMismatch) {
        entries.push({ key, baseline: d.a, candidate: d.b });
        continue;
      }
      let diff = null;
      if (d.changed) {
        diff = `${key.replace("/", "__")}.diff.png`;
        writeFileSync(path.join(out, diff), Buffer.from(d.diffPng, "base64"));
      }
      entries.push({ key, baseline: { w: d.w, h: d.h }, candidate: { w: d.w, h: d.h }, changed: d.changed, total: d.total, diff });
    }
  } finally {
    await browser.close();
  }
  const report = buildReport(entries, threshold);
  writeFileSync(path.join(out, "report.json"), JSON.stringify({ baseline: bDir, candidate: cDir, tolerance, ...report }, null, 2) + "\n");
  writeFileSync(path.join(out, "report.md"), reportMarkdown(report, bDir, cDir));
  console.log(`[screens] compare: ${report.ok ? "OK" : "FAIL"} ${JSON.stringify(report.summary)} -> ${out}`);
  return report.ok ? 0 : 1;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];
try {
  if (cmd === "capture") process.exitCode = await capture(args);
  else if (cmd === "compare") process.exitCode = await compare(args);
  else {
    console.error("usage: node scripts/qa/screens.mjs capture --out <dir> [--url <base> [--storage-state <file>]] | compare <baselineDir> <candidateDir> --out <diffDir> [--threshold 0.001]");
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`[screens] ${e?.stack ?? e}`);
  process.exitCode = 2;
}
