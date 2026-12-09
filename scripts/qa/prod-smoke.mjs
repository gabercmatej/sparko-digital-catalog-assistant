#!/usr/bin/env node
/**
 * Production smoke for ONE disposable reviewer (username must start with "s5disp-"), run by the release operator
 * after a deploy. It reads the credentials file written by `npm run auth:provision -- create` and never prints the
 * password, the activation link or cookies. Results go to stdout and to --log (no secrets).
 *
 *   node scripts/qa/prod-smoke.mjs --credentials .secrets/s6-smoke-<ts>.txt \
 *       [--base-url https://sparko-digital-catalog-assistant.vercel.app] [--log handover/s8/logs/prod-smoke-<ts>.log]
 *       [--expect-engine v2] [--no-chat] [--headed]
 *
 * Flow: unauthenticated checks -> activation in an isolated browser context -> password sign-in -> desktop (1440x900)
 * and mobile (390x844, touch) passes over Home, catalog viewer, Chat, Moj katalog -> second fresh browser is rejected.
 * Every pass also asserts that no pre-S6 (V3.1 or older) catalog is visible and Home is not empty (retention policy).
 * (S8) Home / catalog / Moj katalog also count product images: an <img> that finished loading with naturalWidth 0
 * fails the run; placeholder fallbacks (span[data-quality][role=img]) are reported. Catalog constants re-verified
 * against d6e4fca (retained set = NEW_CATALOG_IDS = src/config/catalogRetention.ts).
 * Cost cap (S8): at most ONE chat turn that reaches the model per run (desktop pass only; the mobile pass checks the
 * engine probe and that the chat input renders, without sending). --no-chat sends none. Exit code 0 = all checks passed.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { chromium } from "playwright";

// ------------------------------------------------------------------------------------------- config
const NEW_CATALOG_IDS = ["spar-4826", "spar-4926", "specialitete-2026", "despar-koper-1926"];
// Every catalog id that existed before Sprint 6 (V3.1 six + historical). None may appear user-facing.
const OLD_CATALOG_IDS = [
  "spar-4426", "interspar-1526", "spar-online-4426", "despar-koper-1626", "mega-spar-0826", "spar-4326",
  "spar-4126", "interspar-1426", "spar-4026",
];
// Visible titles of those catalogs ("SPAR katalog 44/26", "INTERSPAR katalog 15/26", "MEGA SPAR prihranki 08/26", ...).
const OLD_TITLE_RE = /\b(?:katalog|prihranki)\s+(?:4[0-4]|1[4-6]|08)\/26\b/i;
const EMPTY_RE = /\b0 izdelkov\b|Trenutno ni aktivnih ponudb/i;
const RETENTION_NOTICE = "Katalogi so na voljo za testiranje aplikacije.";
const CHAT_PLACEHOLDER = "Vprašaj Sparka o katalogu …";

// ---------------------------------------------------------------------------------------------- args
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
if (flag("help") || !opt("credentials")) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
  process.exit(flag("help") ? 0 : 2);
}
const BASE = new URL(opt("base-url", "https://sparko-digital-catalog-assistant.vercel.app")).origin;
const LOG = opt("log", null);
const EXPECT_ENGINE = opt("expect-engine", "v2");
const CHAT = !flag("no-chat");

// ----------------------------------------------------------------------------------------- logging
const results = [];
function out(line) {
  console.log(line);
  if (LOG) {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, line + "\n");
  }
}
function check(name, ok, detail = "") {
  results.push({ name, ok });
  out(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  return ok;
}
async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    // Error messages from Playwright never contain our secrets (we never pass them as selectors), but trim to be safe.
    check(name, false, String(err?.message ?? err).split("\n")[0].slice(0, 160));
  }
}

// ------------------------------------------------------------------------------------- credentials
function readCredentials(path) {
  const text = readFileSync(path, "utf8").replace(/^﻿/, "");
  const username = /^Username: (.+)$/m.exec(text)?.[1]?.trim();
  const password = /^Password: (.+)$/m.exec(text)?.[1]?.trim();
  const activation = /^Activation URL: (.+)$/m.exec(text)?.[1]?.trim();
  if (!username || !password || !activation) throw new Error("credentials file lacks Username/Password/Activation URL");
  if (!username.startsWith("s5disp-")) throw new Error(`refusing: ${username} is not a disposable (s5disp-) account`);
  if (new URL(activation).origin !== BASE) throw new Error("activation URL origin differs from --base-url");
  return { username, password, activation };
}

// ------------------------------------------------------------------------------------------ checks
async function noOldCatalogs(page, where) {
  const text = await page.locator("body").innerText();
  // Rendered attributes only (hrefs, image srcs, data-*), not <script> payloads: old ids may legitimately remain in data
  // kept for resolving saved items, but must not be rendered.
  const attrs = await page.evaluate(() =>
    [...document.body.querySelectorAll("*:not(script):not(style)")].flatMap((el) => [...el.attributes].map((a) => a.value)).join("\n"),
  );
  const oldTitle = OLD_TITLE_RE.exec(text)?.[0];
  const oldId = OLD_CATALOG_IDS.find((id) => new RegExp(`(^|[/"=?&\\s])${id}([/"&.?\\s]|$)`, "m").test(attrs));
  check(`${where}: no old catalog visible`, !oldTitle && !oldId, oldTitle ?? oldId ?? "");
  return text;
}

const IMG_SEL = "[data-quality] img, [data-mini-card] img, [data-product-card] img";
// ProductImage fallback = span[data-quality=error|needs_review|missing][role=img]; a real image is an <img> in a
// span[data-quality]. Failed = finished loading with naturalWidth 0. Images are scrolled into view first so lazy
// loading is not mistaken for broken. Reports counts and URL tails without query strings only.
async function imageChecks(page, tag, where) {
  await page.evaluate(async (sel) => {
    for (const el of document.querySelectorAll(sel)) {
      el.scrollIntoView({ block: "center" });
      await new Promise((r) => setTimeout(r, 15));
    }
    window.scrollTo(0, 0);
  }, IMG_SEL);
  await page.waitForTimeout(1500);
  const r = await page.evaluate((sel) => {
    const imgs = [...new Set(document.querySelectorAll(sel))];
    const failed = imgs.filter((el) => el.complete && el.naturalWidth === 0).map((el) => (el.getAttribute("src") || "").split("?")[0].slice(-60));
    return { total: imgs.length, failed, pending: imgs.filter((el) => !el.complete).length, placeholders: document.querySelectorAll('span[data-quality][role="img"]').length };
  }, IMG_SEL);
  out(`INFO  ${tag} ${where}: product images ${r.total}, failed ${r.failed.length}, still loading ${r.pending}, placeholders ${r.placeholders}`);
  check(`${tag} ${where}: no product image failed to load`, r.failed.length === 0, r.failed.slice(0, 3).join(", "));
}

async function homeChecks(page, tag) {
  await page.goto(`${BASE}/domov`, { waitUntil: "networkidle" });
  check(`${tag} home: authenticated (stays on /domov)`, new URL(page.url()).pathname === "/domov", new URL(page.url()).pathname);
  const cards = await page.locator("[data-catalog-card]").evaluateAll((els) => els.map((e) => e.getAttribute("data-catalog-card")));
  const unexpected = cards.filter((id) => !NEW_CATALOG_IDS.includes(id));
  check(`${tag} home: catalog carousel shows only the four new catalogs`, cards.length > 0 && unexpected.length === 0, `${cards.length} cards${unexpected.length ? `, unexpected ${unexpected.join(",")}` : ""}`);
  // Home rail renders ProductMiniCard ([data-mini-card]); [data-product-card] is the full card (sheet / chat).
  const products = await page.locator('[data-testid="home-rail"] [data-mini-card]').count();
  const text = await noOldCatalogs(page, `${tag} home`);
  check(`${tag} home: not empty`, products > 0 && !EMPTY_RE.test(text), `${products} product cards`);
  const notices = text.split(RETENTION_NOTICE).length - 1;
  out(`INFO  ${tag} home: retention notice shown ${notices}x (expected once while a retained catalog is past its printed validity)`);
  check(`${tag} home: retention notice at most once`, notices <= 1, String(notices));
  await imageChecks(page, tag, "home");
}

async function catalogChecks(page, tag) {
  await page.goto(`${BASE}/letak`, { waitUntil: "networkidle" });
  const stage = page.locator('[data-testid="leaflet-stage"]');
  await stage.waitFor({ state: "visible", timeout: 20_000 });
  const img = stage.locator("img").first();
  await img.waitFor({ state: "visible", timeout: 20_000 });
  const loaded = await img.evaluate((el) => el.complete && el.naturalWidth > 0);
  check(`${tag} catalog: page image loads`, loaded);
  const sw = page.getByTestId("catalog-switch");
  if (await sw.count()) {
    await sw.first().click();
    const dialog = page.getByRole("dialog", { name: "Izberi katalog" });
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    const dtext = await dialog.innerText();
    check(`${tag} catalog: switcher lists no old catalog`, !OLD_TITLE_RE.test(dtext), OLD_TITLE_RE.exec(dtext)?.[0] ?? "");
    await page.keyboard.press("Escape");
  }
  await noOldCatalogs(page, `${tag} catalog`);
  await imageChecks(page, tag, "catalog");
}

// Hard cap: one model-reaching chat turn per run, whatever the call sites do.
const MAX_CHAT_TURNS = 1;
let chatTurnsSent = 0;

async function chatChecks(page, tag, { send = true } = {}) {
  const probe = await page.request.get(`${BASE}/api/chat/v2`);
  const body = (probe.headers()["content-type"] ?? "").includes("json") ? await probe.json() : {};
  check(`${tag} chat: engine probe = ${EXPECT_ENGINE}`, probe.status() === 200 && body.engine === EXPECT_ENGINE, `${probe.status()} ${body.engine ?? "-"}`);
  if (!CHAT) return;
  await page.goto(`${BASE}/domov`, { waitUntil: "networkidle" });
  const input = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await input.first().waitFor({ state: "visible", timeout: 15_000 });
  if (!send || chatTurnsSent >= MAX_CHAT_TURNS) {
    check(`${tag} chat: input visible (no turn sent: cap ${MAX_CHAT_TURNS} per run)`, await input.first().isVisible(), "input");
    return;
  }
  chatTurnsSent += 1;
  const endpoint = EXPECT_ENGINE === "v2" ? "/api/chat/v2" : "/api/chat";
  const posted = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === endpoint, { timeout: 60_000 });
  await input.first().fill("Katere mlečne izdelke imate v akciji?");
  await input.first().press("Enter");
  const res = await posted;
  check(`${tag} chat: POST ${endpoint}`, res.status() === 200, String(res.status()));
  const reply = page.getByRole("log", { name: "Pogovor s Sparkom" }).locator('[data-role="assistant"]').last();
  await reply.waitFor({ state: "visible", timeout: 60_000 });
  await page.waitForFunction(
    (sel) => {
      const els = document.querySelectorAll(sel);
      const el = els[els.length - 1];
      return el && el.textContent && el.textContent.trim().length > 40 && !el.querySelector("[aria-busy=true]");
    },
    '[role="log"] [data-role="assistant"]',
    { timeout: 90_000 },
  );
  await page.waitForTimeout(1500); // let streaming settle
  const engine = await reply.getAttribute("data-chat-engine");
  check(`${tag} chat: reply rendered by ${EXPECT_ENGINE}`, engine === null || engine === EXPECT_ENGINE, engine ?? "no attribute");
  const replyText = await reply.innerText();
  check(`${tag} chat: answer non-empty and cites no old catalog`, replyText.trim().length > 40 && !OLD_TITLE_RE.test(replyText), OLD_TITLE_RE.exec(replyText)?.[0] ?? `${replyText.length} chars`);
  const productCards = await page.getByRole("log", { name: "Pogovor s Sparkom" }).locator("[data-product-card], [data-reco-item]").count();
  out(`INFO  ${tag} chat: ${productCards} product cards in reply`);
  await noOldCatalogs(page, `${tag} chat`);
}

async function mojKatalogChecks(page, tag) {
  await page.goto(`${BASE}/domov`, { waitUntil: "networkidle" });
  // Home rail cards have no "+" corner: open the first product's sheet and add it from the full card there.
  const first = page.locator('[data-testid="home-rail"] [data-mini-card] button').first();
  await first.waitFor({ state: "visible", timeout: 15_000 });
  await first.click();
  // A later pass in the same browser finds the product already saved ("V Mojem katalogu"): that is the persisted
  // state, so only click when the add button is shown. Either way the item must then be listed in Moj katalog.
  const dialog = page.getByRole("dialog");
  const add = dialog.getByRole("button", { name: /^Dodaj v Moj katalog/ }).first();
  const already = dialog.getByRole("link", { name: /V Mojem katalogu/i }).or(dialog.getByRole("button", { name: /V mojem katalogu/i })).first();
  await add.or(already).first().waitFor({ state: "visible", timeout: 15_000 });
  if (await add.isVisible()) await add.click();
  else out(`INFO  ${tag} moj katalog: first product already saved in this browser`);
  await page.goto(`${BASE}/moj-katalog`, { waitUntil: "networkidle" });
  const SAVED = 'section[aria-label="Moji izdelki"] li';
  const saved = await page.locator(SAVED).count();
  check(`${tag} moj katalog: saved product visible`, saved > 0, `${saved} items`);
  await noOldCatalogs(page, `${tag} moj katalog`);
  await imageChecks(page, tag, "moj katalog");
  await page.reload({ waitUntil: "networkidle" });
  const after = await page.locator(SAVED).count();
  check(`${tag} moj katalog: survives reload`, after > 0, `${after} items`);
}

// -------------------------------------------------------------------------------------------- main
async function main() {
  const creds = readCredentials(opt("credentials"));
  out(`# prod smoke ${new Date().toISOString()} base=${BASE} user=${creds.username} expect-engine=${EXPECT_ENGINE}`);
  const browser = await chromium.launch({ headless: !flag("headed") });
  try {
    // 1. Unauthenticated: pages redirect to /prijava, APIs 401, assets blocked.
    const anon = await browser.newContext();
    await step("anon checks", async () => {
      for (const path of ["/", "/domov", "/letak", "/moj-katalog"]) {
        const r = await anon.request.get(`${BASE}${path}`, { maxRedirects: 0 });
        const loc = r.headers()["location"] ?? "";
        check(`anon ${path} -> /prijava`, r.status() >= 300 && r.status() < 400 && loc.includes("/prijava"), `${r.status()}`);
      }
      for (const [method, path] of [["get", "/api/chat/v2"], ["post", "/api/chat/v2"], ["post", "/api/chat"]]) {
        const r = await anon.request[method](`${BASE}${path}`, { maxRedirects: 0, data: method === "post" ? {} : undefined });
        check(`anon ${method.toUpperCase()} ${path} -> 401`, r.status() === 401, String(r.status()));
      }
      const r = await anon.request.get(`${BASE}/prijava`);
      check("anon /prijava -> 200", r.status() === 200, String(r.status()));
    });
    await anon.close();

    // 2. Activation in an isolated context (this context becomes the reviewer's only authorized browser).
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await step("activation", async () => {
      await page.goto(creds.activation, { waitUntil: "networkidle" });
      check("activation: token removed from URL", !page.url().includes("token="), new URL(page.url()).pathname);
      await page.locator("#login-identifier").fill(creds.username);
      await page.locator("#login-password").fill(creds.password);
      await Promise.all([page.waitForURL((u) => u.pathname === "/domov", { timeout: 30_000 }), page.locator('button[type="submit"]').click()]);
      const names = (await ctx.cookies()).map((c) => c.name);
      check("activation: session + device cookies set", names.includes("sparko_session") && names.includes("sparko_device"));
    });

    // 3. Desktop pass.
    await step("desktop home", () => homeChecks(page, "desktop"));
    await step("desktop catalog", () => catalogChecks(page, "desktop"));
    await step("desktop chat", () => chatChecks(page, "desktop"));
    await step("desktop moj katalog", () => mojKatalogChecks(page, "desktop"));

    // 4. Mobile pass in the SAME browser (same cookies), phone viewport + touch.
    await page.close();
    const state = await ctx.storageState();
    await ctx.close();
    const mctx = await browser.newContext({ storageState: state, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    const mpage = await mctx.newPage();
    await step("mobile home", () => homeChecks(mpage, "mobile"));
    await step("mobile catalog", () => catalogChecks(mpage, "mobile"));
    await step("mobile chat", () => chatChecks(mpage, "mobile", { send: false }));
    await step("mobile moj katalog", () => mojKatalogChecks(mpage, "mobile"));
    await step("mobile session refresh", async () => {
      await mpage.reload({ waitUntil: "networkidle" });
      const s = await mpage.request.get(`${BASE}/api/auth/session`);
      check("session still valid after reload", s.status() === 200, String(s.status()));
    });
    await mctx.close();

    // 5. A second, fresh browser is rejected even with the correct password.
    const other = await browser.newContext();
    await step("second browser", async () => {
      // Send Origin: without it the same-origin guard answers 403 "forbidden" before the device check ever runs,
      // and the step would pass without testing the one-browser rule.
      const r = await other.request.post(`${BASE}/api/auth/login`, {
        headers: { Origin: new URL(BASE).origin },
        data: { identifier: creds.username, password: creds.password, next: "/domov" },
      });
      const body = await r.json().catch(() => ({}));
      check("second browser login rejected as device_limit", r.status() === 403 && body.code === "device_limit", `${r.status()} ${body.code ?? "no code"}`);
    });
    await other.close();
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => !r.ok);
  out(`# ${results.length - failed.length}/${results.length} passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join("; ")}` : ""}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  out(`ERROR ${String(err?.message ?? err).split("\n")[0].slice(0, 200)}`);
  process.exit(2);
});
