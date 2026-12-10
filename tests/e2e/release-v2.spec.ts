import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
import {
  E2E_ADMIN,
  E2E_ADMIN_PASSWORD,
  E2E_CHAT_V2_MODE,
  E2E_CHAT_V2_PIPELINE,
  E2E_V2_INTERNAL_PASSWORD,
  E2E_V2_INTERNAL_USER,
  V2_INTERNAL_STATE_FILE,
} from "./auth-credentials";

/**
 * Release flows for Chat V2 behind the server-side access gate (CHAT_V2_MODE of the Playwright server, default
 * "internal"; re-run with E2E_CHAT_V2_MODE=off|all). The model is never called: the server has no ANTHROPIC_API_KEY
 * (V2 answers in its deterministic offline mode) and the "provider" cases are SSE bodies served by page.route.
 */
const MODE = E2E_CHAT_V2_MODE;
const ADMIN_V2 = MODE === "internal" || MODE === "allowlist" || MODE === "all";
const INTERNAL_V2 = ADMIN_V2; // listed in CHAT_V2_INTERNAL
const REVIEWER_V2 = MODE === "all";

const catalog = JSON.parse(readFileSync(path.join(process.cwd(), "src/data/catalog.json"), "utf8")) as {
  offers: { id: string }[];
};
const OFFER_ID = catalog.offers[0].id;

const chatInput = (page: Page) => page.getByPlaceholder("Vprašaj Sparka o katalogu …");
const log = (page: Page) => page.getByRole("log", { name: "Pogovor s Sparkom" });
const lastReply = (page: Page) => log(page).locator('[data-role="assistant"]').last();
const storedConversations = (page: Page) =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope")) ?? "{}").conversations ?? []).length as number);
const sessionScope = (page: Page) => page.evaluate(() => localStorage.getItem("sparko:v2:session-scope") ?? "");

let ip = 0;
const nextIp = () => `10.77.${Math.floor(Math.random() * 250)}.${(++ip % 250) + 1}`;
const ipOf = new WeakMap<BrowserContext, string>();
/** API-request POSTs send no Origin of their own (a browser does), and state-changing routes reject a missing one. */
const originOf = (baseURL: string) => ({ Origin: new URL(baseURL).origin });

const opened: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close().catch(() => {})));
});

async function contextFor(browser: Browser, baseURL: string, who: "admin" | "internal" | "none"): Promise<{ context: BrowserContext; page: Page }> {
  const viewport = test.info().project.use.viewport ?? { width: 390, height: 844 };
  const context = await browser.newContext({
    baseURL,
    viewport,
    storageState: who === "internal" ? V2_INTERNAL_STATE_FILE : { cookies: [], origins: [] },
  });
  opened.push(context);
  // Own client IP per context (login/chat limiters are per IP). Not via extraHTTPHeaders: WebKit fails the app's own
  // CORS-mode fetches "due to access control checks" when a page-level header is injected.
  const clientIp = nextIp();
  await context.route(/\/api\//, (route) => route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": clientIp } }));
  ipOf.set(context, clientIp);
  // Fresh sign-in per test: the storage test signs out, which ends the saved session for later projects. The internal
  // reviewer keeps the device cookie from setup (one browser per reviewer), so only its session is renewed here.
  if (who !== "none") {
    const [identifier, password] = who === "admin" ? [E2E_ADMIN, E2E_ADMIN_PASSWORD] : [E2E_V2_INTERNAL_USER, E2E_V2_INTERNAL_PASSWORD];
    const res = await context.request.post("/api/auth/login", { data: { identifier, password, next: "/domov" }, headers: { "x-forwarded-for": clientIp, ...originOf(baseURL) } });
    expect(res.status(), await res.text()).toBe(200);
  }
  return { context, page: await context.newPage() };
}

async function probe(request: APIRequestContext): Promise<{ status: number; engine: string | null }> {
  const res = await request.get("/api/chat/v2", { maxRedirects: 0 });
  const body = res.headers()["content-type"]?.includes("json") ? ((await res.json()) as { engine?: string }) : {};
  return { status: res.status(), engine: body.engine ?? null };
}

const v2Body = () => ({ conversationId: `e2e-${Date.now()}`, turnId: `t-${Date.now()}`, text: "Koliko stane mleko?", history: [] });

const isChatPost = (r: Request) => r.method() === "POST" && /\/api\/chat(\/v2)?$/.test(new URL(r.url()).pathname);
const inflight = new WeakMap<Page, Set<Request>>();

/** Opens the chat on a clean per-account store; records every chat POST. */
async function openChat(page: Page): Promise<{ posts: string[] }> {
  const posts: string[] = [];
  const open = new Set<Request>();
  inflight.set(page, open);
  page.on("request", (r) => {
    if (!isChatPost(r)) return;
    posts.push(new URL(r.url()).pathname);
    open.add(r);
  });
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => open.delete(r));
  await page.goto("/");
  await page.evaluate(() => {
    const scope = localStorage.getItem("sparko:v2:session-scope");
    if (scope) localStorage.removeItem("sparko:v2:u:" + scope);
  });
  await page.goto("/");
  await expect(chatInput(page)).toBeVisible();
  await page.waitForLoadState("networkidle"); // hydrated, engine probe settled
  return { posts };
}

/** Fills the chat composer until the app has taken the text (Send enabled): WebKit can drop a fill made before the
 * composer is live, leaving text in the field that the app never saw. */
async function fillComposer(page: Page, text: string) {
  const send = page.locator('form button[data-action="send"]');
  await expect(async () => {
    await chatInput(page).fill("");
    await chatInput(page).fill(text);
    await expect(send).toBeEnabled({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
}

async function ask(page: Page, text: string) {
  const users = log(page).locator('[data-role="user"]');
  const before = await users.count();
  await fillComposer(page, text);
  await chatInput(page).press("Enter");
  await expect(users).toHaveCount(before + 1);
  await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
  // The V2 stream (and any V1 fallback request) has ended, and the UI has settled on the final reply.
  const open = inflight.get(page);
  if (open) await expect.poll(() => open.size, { timeout: 20_000 }).toBe(0);
  await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0);
}

const sse = (...events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

/** Serves POST /api/chat/v2 from `body` (a mocked provider); the GET probe still reaches the real server. */
async function mockV2Post(page: Page, fulfil: { status?: number; body: string; contentType?: string }) {
  await page.route("**/api/chat/v2", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: fulfil.status ?? 200, contentType: fulfil.contentType ?? "text/event-stream", body: fulfil.body })
      : route.continue(),
  );
}

// ------------------------------------------------------------------------------------------- access gate

test.describe(`access gate (CHAT_V2_MODE=${MODE})`, () => {
  test("probe and POST apply the same server rule per account", async ({ browser, baseURL, page }) => {
    const reviewer = page.request; // shared e2e-reviewer session
    const admin = (await contextFor(browser, baseURL!, "admin")).context.request;
    const internal = (await contextFor(browser, baseURL!, "internal")).context.request;

    const cases: [string, APIRequestContext, boolean][] = [
      ["reviewer", reviewer, REVIEWER_V2],
      ["admin", admin, ADMIN_V2],
      ["internal user", internal, INTERNAL_V2],
    ];
    for (const [who, req, eligible] of cases) {
      const p = await probe(req);
      if (MODE === "off") expect(p.status, who).toBe(404);
      else expect(p, who).toEqual({ status: 200, engine: eligible ? "v2" : "v1" });

      const post = await req.post("/api/chat/v2", { data: v2Body(), headers: originOf(baseURL!) });
      if (eligible) {
        expect(post.status(), who).toBe(200);
        expect(post.headers()["content-type"], who).toContain("text/event-stream");
        const text = await post.text();
        expect(text, who).toContain('"type":"done"');
        expect(text, who).not.toContain('"type":"error"');
      } else {
        expect(post.status(), who).toBe(404);
      }
    }
  });

  test("nothing the client sends can grant V2", async ({ page, baseURL }) => {
    if (REVIEWER_V2) {
      // S7 R4 #11 (no mode skips): every account is eligible here, so the inverse holds: client flags cannot opt out.
      await page.goto("/");
      await page.evaluate(() => {
        localStorage.setItem("sparko:chat-v2", "0");
        localStorage.setItem("chatV2", "off");
      });
      await page.context().addCookies([{ name: "chat_v2", value: "off", url: baseURL! }]);
      const { posts } = await openChat(page);
      await ask(page, "Koliko stane mleko?");
      expect(posts).toEqual(["/api/chat/v2"]);
      return;
    }
    const req = page.request;
    const spoofs: Record<string, string>[] = [{ "x-chat-engine": "v2" }, { "x-sparko-v2": "1" }, { "x-sparko-role": "admin", "x-user": "e2e-admin" }];
    for (const headers of spoofs) {
      const res = await req.post("/api/chat/v2?engine=v2&v2=1&role=admin", { data: { ...v2Body(), engine: "v2", role: "admin", username: "e2e-admin" }, headers: { ...headers, ...originOf(baseURL!) } });
      expect(res.status(), JSON.stringify(headers)).toBe(404);
    }
    // Extra client cookies next to the real session cookie change nothing either.
    await page.context().addCookies([{ name: "chat_v2", value: "on", url: baseURL! }]);
    expect((await req.post("/api/chat/v2", { data: v2Body(), headers: originOf(baseURL!) })).status()).toBe(404);
    await page.goto("/");
    await page.evaluate(() => {
      localStorage.setItem("sparko:chat-v2", "1");
      localStorage.setItem("chatV2", "on");
    });
    const { posts } = await openChat(page);
    await ask(page, "Koliko stane mleko?");
    expect(posts).toEqual(["/api/chat"]);
  });

  test("signed out: no probe answer, no V2", async ({ browser, baseURL }) => {
    const { context } = await contextFor(browser, baseURL!, "none");
    const p = await probe(context.request);
    expect(p.engine).toBeNull();
    const post = await context.request.post("/api/chat/v2", { data: v2Body(), maxRedirects: 0, headers: { "x-forwarded-for": ipOf.get(context)!, ...originOf(baseURL!) } });
    expect(post.status()).not.toBe(200);
  });
});

// ------------------------------------------------------------------------------------------- engine in the UI

test("the shared reviewer's chat turn goes to the engine the server picked", async ({ page }) => {
  const { posts } = await openChat(page);
  await ask(page, "Koliko stane mleko?");
  expect(posts).toEqual(REVIEWER_V2 ? ["/api/chat/v2"] : ["/api/chat"]);
  await expect(lastReply(page)).not.toBeEmpty();
});

test.describe("eligible account (admin)", () => {
  test.skip(!ADMIN_V2, `admins are not eligible with CHAT_V2_MODE=${MODE}`);

  test("real V2 stream without a model key: offline answer, no V1 call", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    const { posts } = await openChat(page);
    const response = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/chat/v2"));
    await ask(page, "Koliko stane mleko?");
    const res = await response;
    expect(res.status()).toBe(200);
    // The pipeline header is set only by the core engine (legacy stays header-free).
    if (E2E_CHAT_V2_PIPELINE === "core") expect(res.headers()["x-sparko-pipeline"]).toBe("core");
    else expect(res.headers()["x-sparko-pipeline"]).toBeUndefined();
    expect(posts).toEqual(["/api/chat/v2"]);
    await expect(lastReply(page)).not.toBeEmpty();
    await expect(lastReply(page)).not.toContainText("Sparko trenutno ne more odgovoriti");
  });

  test("mocked provider: streamed text, product cards and the archive marker", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await mockV2Post(page, {
      body: sse(
        { type: "status", text: "Iščem v katalogu" },
        { type: "text_delta", text: "Tole sem našel " },
        { type: "text_delta", text: "v zadnjem katalogu." },
        { type: "block", block: { type: "products", offerIds: [OFFER_ID] } },
        { type: "done", mode: "live", contextProductIds: [], catalogMode: "archive", archive: { validFrom: "2026-10-28", validTo: "2026-11-10", catalogIds: ["x"] } },
      ),
    });
    const { posts } = await openChat(page);
    await ask(page, "Kaj je v akciji?");
    await expect(lastReply(page)).toContainText("Tole sem našel v zadnjem katalogu.");
    const marker = lastReply(page).locator("[data-archive-marker]");
    await expect(marker).toBeVisible();
    await expect(marker).toContainText("Arhiv: ponudba iz kataloga, ki je veljal");
    await expect(lastReply(page).locator("[data-archive]")).toBeVisible();
    await expect(lastReply(page).locator("[data-archive] [data-product-card]").first()).toBeVisible();
    expect(posts).toEqual(["/api/chat/v2"]);
    // No horizontal overflow from the caption on any viewport.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    // Stored with the message: still there after a reload.
    await page.reload();
    await expect(lastReply(page).locator("[data-archive-marker]")).toBeVisible();
  });

  test("current-mode answer carries no archive marker", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await mockV2Post(page, {
      body: sse(
        { type: "text_delta", text: "Izdelek je v katalogu." },
        { type: "block", block: { type: "products", offerIds: [OFFER_ID] } },
        { type: "done", mode: "live", contextProductIds: [], catalogMode: "current" },
      ),
    });
    await openChat(page);
    await ask(page, "Mleko");
    await expect(lastReply(page)).toContainText("Izdelek je v katalogu.");
    await expect(lastReply(page).locator("[data-archive-marker]")).toHaveCount(0);
  });

  for (const [name, fulfil] of [
    ["provider error event before the first token", { body: sse({ type: "status", text: "Iščem" }, { type: "error", code: "server_error", message: "x" }) }],
    ["HTTP 500 from V2", { status: 500, contentType: "application/json", body: JSON.stringify({ error: "x", code: "server_error" }) }],
    ["stream that ends without done", { body: sse({ type: "status", text: "Iščem" }) }],
  ] as const) {
    test(`${name}: the turn is answered by V1`, async ({ browser, baseURL }) => {
      const { page } = await contextFor(browser, baseURL!, "admin");
      await mockV2Post(page, fulfil);
      const { posts } = await openChat(page);
      await ask(page, "Koliko stane mleko?");
      await expect.poll(() => posts).toEqual(["/api/chat/v2", "/api/chat"]);
      await expect(lastReply(page)).not.toBeEmpty();
      await expect(lastReply(page).locator("[data-archive-marker]")).toHaveCount(0);
      await expect(lastReply(page).getByRole("button", { name: /Poskusi znova/ })).toHaveCount(0);
      await expect(log(page).locator("[data-role]")).toHaveCount(2);
    });
  }

  test("error after the first token keeps the V2 text, no V1 call", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await mockV2Post(page, { body: sse({ type: "text_delta", text: "Delni odgovor iz V2." }, { type: "error", code: "server_error", message: "x" }) });
    const { posts } = await openChat(page);
    await ask(page, "Koliko stane mleko?");
    await expect(lastReply(page)).toContainText("Delni odgovor iz V2.");
    expect(posts).toEqual(["/api/chat/v2"]);
  });
});

// ------------------------------------------------------------------------------------------- init race

/** Holds the engine probe (GET /api/chat/v2) for `delayMs` (or forever when null); POSTs pass through. */
async function holdProbe(page: Page, delayMs: number | null) {
  await page.route("**/api/chat/v2", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    if (delayMs === null) return; // never answered: the client must stop waiting on its own
    await new Promise((r) => setTimeout(r, delayMs));
    await route.continue().catch(() => {});
  });
}

/** Records chat POSTs without waiting for the page to settle (the probe may still be pending). */
function recordPosts(page: Page): string[] {
  const posts: string[] = [];
  const open = new Set<Request>();
  inflight.set(page, open);
  page.on("request", (r) => {
    if (!isChatPost(r)) return;
    posts.push(new URL(r.url()).pathname);
    open.add(r);
  });
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => open.delete(r));
  return posts;
}

/** Clears this account's stored chats, then loads `url` WITHOUT waiting for networkidle. */
async function freshLoad(page: Page, url: string) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    const scope = localStorage.getItem("sparko:v2:session-scope");
    if (scope) localStorage.removeItem("sparko:v2:u:" + scope);
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
}

/** Types and sends as soon as the composer accepts input (store hydrated); does not wait for the engine probe. */
async function sendAsap(page: Page, text: string, prior = 0) {
  const users = log(page).locator('[data-role="user"]');
  // Before the store hydrates the send is refused and the text stays in the field, so retry quickly until it lands.
  // `prior` = user turns already stored (a returning session), so a re-send can never be mistaken for the first one.
  await expect(async () => {
    if ((await users.count()) <= prior) {
      // Refill when the field or the app lost the text (WebKit: a fill before hydration stays in the DOM only).
      if ((await chatInput(page).inputValue()) !== text || (await page.locator('form button[data-action="send"]:enabled').count()) === 0) {
        await chatInput(page).fill("");
        await chatInput(page).fill(text);
      }
      await chatInput(page).press("Enter");
    }
    await expect(users).toHaveCount(prior + 1, { timeout: 500 });
  }).toPass({ timeout: 15_000, intervals: [50, 100, 200] });
}

test.describe("init race: the first message uses the server-picked engine", () => {
  test.skip(!ADMIN_V2, `admins are not eligible with CHAT_V2_MODE=${MODE}`);

  test("initial load with a slow probe: the first turn waits for it and goes to V2", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await freshLoad(page, "/");
    await holdProbe(page, 900);
    const posts = recordPosts(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await sendAsap(page, "Koliko stane mleko?");
    await expect(page.locator('[data-chat-engine="v2"]').first()).toBeAttached({ timeout: 15_000 });
    await expect.poll(() => posts.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
    expect(posts).toEqual(["/api/chat/v2"]);
    await expect(lastReply(page)).toHaveAttribute("data-chat-engine", "v2");
    await expect(lastReply(page)).not.toBeEmpty();
  });

  test("probe never answers: the first turn falls back to V1 after the wait cap", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await freshLoad(page, "/");
    await holdProbe(page, null);
    const posts = recordPosts(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await sendAsap(page, "Koliko stane mleko?");
    await expect.poll(() => posts.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
    expect(posts).toEqual(["/api/chat"]);
    await expect(lastReply(page)).toHaveAttribute("data-chat-engine", "v1");
    await expect(lastReply(page)).not.toBeEmpty();
    // The view never claimed V2 and was not stuck: it still says "pending" (probe unanswered), and the turn ended.
    await expect(page.locator('[data-chat-engine="pending"]').first()).toBeAttached();
  });

  test("home submit before the probe settles goes to V2", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    await freshLoad(page, "/");
    await holdProbe(page, 900);
    const posts = recordPosts(page);
    await page.goto("/domov", { waitUntil: "domcontentloaded" });
    const home = page.locator("#home-chat-input");
    const send = page.locator('[data-home-composer] button[data-action="send"]');
    await expect(async () => {
      await home.fill("Koliko stane mleko?");
      await expect(send).toBeEnabled({ timeout: 200 });
    }).toPass({ timeout: 15_000 });
    await home.press("Enter");
    await expect(page).toHaveURL(/\/$/);
    await expect.poll(() => posts.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
    expect(posts).toEqual(["/api/chat/v2"]);
    await expect(lastReply(page)).toHaveAttribute("data-chat-engine", "v2");
  });

  test("returning session: refresh and direct navigation keep V2 for the next first message", async ({ browser, baseURL }) => {
    const { page } = await contextFor(browser, baseURL!, "admin");
    const { posts } = await openChat(page);
    await ask(page, "Koliko stane mleko?");
    expect(posts).toEqual(["/api/chat/v2"]);
    await holdProbe(page, 700);
    for (const step of ["reload", "direct"] as const) {
      posts.length = 0;
      if (step === "reload") await page.reload({ waitUntil: "domcontentloaded" });
      else await page.goto("/", { waitUntil: "domcontentloaded" });
      const prior = step === "reload" ? 1 : 2;
      await sendAsap(page, `Pa jogurt? (${step})`, prior);
      await expect(log(page).locator('[data-role="assistant"]')).toHaveCount(prior + 1, { timeout: 20_000 });
      await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
      expect(posts, step).toEqual(["/api/chat/v2"]);
      await expect(lastReply(page), step).toHaveAttribute("data-chat-engine", "v2");
    }
  });

  test("throttled network (slow 3G-like): the first message still uses V2", async ({ browser, baseURL, browserName }) => {
    test.skip(browserName !== "chromium", "network emulation via CDP is Chromium-only");
    const { context, page } = await contextFor(browser, baseURL!, "admin");
    await freshLoad(page, "/");
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 400, downloadThroughput: 200 * 1024, uploadThroughput: 100 * 1024 });
    const posts = recordPosts(page);
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
    await sendAsap(page, "Koliko stane mleko?");
    await expect.poll(() => posts.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 30_000 });
    expect(posts).toEqual(["/api/chat/v2"]);
    await expect(lastReply(page)).toHaveAttribute("data-chat-engine", "v2");
  });
});

// ------------------------------------------------------------------------------------------- storage isolation

async function signOut(page: Page) {
  const button = page.getByRole("button", { name: "Odjava" });
  if (!(await button.isVisible())) await page.getByRole("button", { name: "Odpri meni" }).first().click();
  await button.click();
  await expect(page).toHaveURL(/\/prijava/);
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/prijava");
  await page.waitForLoadState("networkidle"); // hydrated: WebKit drops text typed into the server-rendered form
  await page.getByLabel("Uporabniško ime ali e-pošta").fill(username);
  await page.getByLabel("Geslo", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Prijavi se" }).click();
  await expect(page).toHaveURL(/\/domov$/);
}

test("per-account storage: one browser, two accounts, no shared conversations", async ({ browser, baseURL }) => {
  const { page } = await contextFor(browser, baseURL!, "internal");
  await openChat(page);
  await ask(page, "Koliko stane mleko?");
  expect(await storedConversations(page)).toBe(1);
  const firstScope = await sessionScope(page);
  expect(firstScope).not.toBe("");

  // The store announces the account's scope a moment after navigation commits. Reading storage before that looks at no
  // account at all, so 0 could pass falsely and 1 could fail falsely: wait for the right account, then require the exact count.
  await signOut(page);
  await signIn(page, E2E_ADMIN, E2E_ADMIN_PASSWORD);
  await page.goto("/");
  await expect(chatInput(page)).toBeVisible();
  await expect(log(page).locator("[data-role]")).toHaveCount(0);
  await expect.poll(async () => { const s = await sessionScope(page); return s !== "" && s !== firstScope; }).toBe(true);
  expect(await storedConversations(page)).toBe(0);
  await expect(page.getByText("Koliko stane mleko?")).toHaveCount(0);

  await signOut(page);
  await signIn(page, E2E_V2_INTERNAL_USER, E2E_V2_INTERNAL_PASSWORD);
  await page.goto("/");
  await expect(chatInput(page)).toBeVisible();
  await expect.poll(() => sessionScope(page)).toBe(firstScope);
  expect(await storedConversations(page)).toBe(1);
});
