import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_ADMIN, E2E_ADMIN_PASSWORD, e2eStore, provisionAccount, type Provisioned } from "./auth-credentials";

/**
 * Release gate for the access system (S9 A5-04, audit F-06 / SE-4). Runs against the fake store with a blank
 * ANTHROPIC_API_KEY (scripts/e2e/run.mjs). Every test starts signed out; "another browser" is a fresh browser context.
 * The login limiter allows 20 attempts per IP per 15 min, so each context presents its own (spoofed) x-forwarded-for.
 */
test.use({ storageState: { cookies: [], origins: [] } });

const MSG = {
  device: "Ta račun je že aktiviran v drugem brskalniku ali napravi. Za ponastavitev dostopa se obrnite na skrbnika.",
  revoked: "Dostop do tega računa ni na voljo.",
};

let ipCounter = 0;
const nextIp = () => `10.${30 + Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 250)}.${(++ipCounter % 250) + 1}`;
let nameCounter = 0;
const uniqueName = () => `e2e-rel-${Date.now().toString(36)}${(++nameCounter).toString(36)}`;

const opened: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close().catch(() => {})));
});

async function freshBrowser(browser: Browser, baseURL: string, viewport = { width: 390, height: 844 }) {
  const context = await browser.newContext({
    baseURL,
    viewport,
    storageState: { cookies: [], origins: [] },
  });
  opened.push(context);
  // Own client IP per context. Not via extraHTTPHeaders: WebKit fails the app's own CORS-mode fetches "due to access
  // control checks" when a page-level header is injected. The page's /api requests carry it via the route instead.
  const clientIp = nextIp();
  await context.route(/\/api\//, (route) => route.continue({ headers: { ...route.request().headers(), "x-forwarded-for": clientIp } }));
  return { context, page: await context.newPage() };
}

const newReviewer = (): Promise<Provisioned> => provisionAccount(e2eStore(), uniqueName(), "reviewer");

async function fillLogin(page: Page, identifier: string, password: string, button = "Prijavi se") {
  await page.waitForLoadState("networkidle"); // hydrated: WebKit drops text typed into the server-rendered form
  await page.getByLabel("Uporabniško ime ali e-pošta").fill(identifier);
  await page.getByLabel("Geslo", { exact: true }).fill(password);
  await page.getByRole("button", { name: button }).click();
}

async function activate(page: Page, r: Provisioned) {
  await page.goto(`/aktivacija?token=${r.token}`);
  await expect(page).toHaveURL(/\/aktivacija$/);
  await fillLogin(page, r.account.username, r.password, "Aktiviraj dostop");
  await expect(page).toHaveURL(/\/domov$/);
}

async function signIn(page: Page, username: string, password: string) {
  await page.goto("/prijava");
  await fillLogin(page, username, password);
}

const alertWith = (page: Page, text: string) => page.getByRole("alert").filter({ hasText: text });
const menu = (page: Page) => page.getByRole("button", { name: "Odpri meni" }).first();
const cookieNames = async (context: BrowserContext) => (await context.cookies()).map((c) => c.name);

test("anonymous: the app redirects to /prijava and the APIs answer 401", async ({ browser, baseURL }) => {
  const { page, context } = await freshBrowser(browser, baseURL!);
  for (const path of ["/", "/domov", "/skrbnik"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/prijava/);
  }
  await expect(page.getByRole("button", { name: "Prijavi se" })).toBeVisible();
  const chat = await context.request.post("/api/chat", { data: { messages: [{ role: "user", content: "pozdravljen" }] }, headers: { Origin: new URL(baseURL!).origin } });
  expect(chat.status()).toBe(401);
  expect((await context.request.get("/api/admin/accounts")).status()).toBe(401);
});

test("activation: the one-time link signs the browser in and binds it", async ({ browser, baseURL }) => {
  const r = await newReviewer();
  const { page, context } = await freshBrowser(browser, baseURL!);
  await activate(page, r);
  expect(page.url()).not.toContain(r.token!);
  const names = await cookieNames(context);
  expect(names).toContain("sparko_session");
  expect(names).toContain("sparko_device");
  await page.reload();
  await expect(page).toHaveURL(/\/domov$/);
  await expect(menu(page)).toBeVisible();
});

test("one browser per account: a second fresh browser is rejected, the first keeps working", async ({ browser, baseURL }) => {
  const r = await newReviewer();
  const first = await freshBrowser(browser, baseURL!);
  await activate(first.page, r);

  const second = await freshBrowser(browser, baseURL!);
  await signIn(second.page, r.account.username, r.password);
  await expect(alertWith(second.page, MSG.device)).toBeVisible();
  await expect(second.page).toHaveURL(/\/prijava/);
  expect(await cookieNames(second.context)).not.toContain("sparko_session");

  // The used activation link is dead in the second browser too.
  await second.page.goto(`/aktivacija?token=${r.token}`);
  await fillLogin(second.page, r.account.username, r.password, "Aktiviraj dostop");
  await expect(second.page).not.toHaveURL(/\/domov/);

  await first.page.reload();
  await expect(first.page).toHaveURL(/\/domov$/);
});

test("revoked: an admin revoke ends the live session and sign-in is refused", async ({ browser, baseURL }) => {
  const r = await newReviewer();
  const name = r.account.username;
  const rev = await freshBrowser(browser, baseURL!);
  await activate(rev.page, r);

  const admin = await freshBrowser(browser, baseURL!, { width: 1280, height: 900 });
  await signIn(admin.page, E2E_ADMIN, E2E_ADMIN_PASSWORD);
  await expect(admin.page).toHaveURL(/\/domov$/);
  await admin.page.goto("/skrbnik");
  await expect(admin.page).toHaveURL(/\/skrbnik$/);
  admin.page.on("dialog", (d) => void d.accept());
  const row = admin.page.locator(`tbody[data-account="${name}"]`);
  await expect(row.getByText("Aktiviran", { exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Prekliči dostop" }).click();
  await expect(row.getByText("Preklican", { exact: true })).toBeVisible();

  // The still-open reviewer session is rejected on the next request, page and API alike.
  expect((await rev.context.request.get("/api/admin/accounts")).status()).toBe(401);
  await rev.page.reload();
  await expect(rev.page).toHaveURL(/\/prijava/);
  await fillLogin(rev.page, name, r.password);
  await expect(alertWith(rev.page, MSG.revoked)).toBeVisible();
  await expect(rev.page).not.toHaveURL(/\/domov/);
});

test("a reviewer cannot reach /skrbnik or the admin API", async ({ browser, baseURL }) => {
  const r = await newReviewer();
  const { page, context } = await freshBrowser(browser, baseURL!);
  await activate(page, r);
  await menu(page).click();
  await expect(page.getByRole("link", { name: "Statistika obiskov" })).toHaveCount(0);
  await page.goto("/skrbnik");
  await expect(page).toHaveURL(/\/domov$/);
  expect((await context.request.get("/api/admin/accounts")).status()).toBe(403);
});
