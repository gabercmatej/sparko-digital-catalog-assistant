import { expect, test, type Page } from "@playwright/test";
import { getCatalog, offers } from "@/lib/catalog";
import { isRetained, isUserFacingCatalog, offerPhase, retentionNotice, userFacingCatalogs } from "@/lib/catalogRetention";
import { catalogValidity } from "@/lib/offerStatus";
import { E2E_CHAT_V2_MODE } from "./auth-credentials";
import { offerOf, pagesWithProducts, productsByPage } from "./catalog-data";

/**
 * Archive / retention behaviour at the run's clock (S7 R4 #11: rewritten so it runs, never skips, at every clock of the
 * matrix). The day is the server clock the runner set (E2E_TEST_NOW -> SPARKO_TEST_NOW), else the real date. Every
 * expectation is derived from the app's own phase function (offerPhase / catalogValidity over offerPhase.ts), so the
 * same spec covers "some catalogs current" (2026-12-07, 2026-12-09) and "everything past its printed validity"
 * (2027-01-05, retained catalogs labelled with their printed dates, never as current). Runs on phone, tablet, desktop.
 */
const TODAY = (process.env.E2E_TEST_NOW || new Date().toISOString()).slice(0, 10);
const NOW = new Date(`${TODAY}T12:00:00Z`);

const facing = offers.filter((o) => getCatalog(o.catalogId) && isUserFacingCatalog(o.catalogId));
const ANY_CURRENT = facing.some((o) => offerPhase(o, NOW) === "current");
const ANY_SHOPPABLE = facing.some((o) => ["current", "expired-retained"].includes(offerPhase(o, NOW)));
const NOTICE = retentionNotice(NOW);
const PLAIN_EXPIRED = /Ponudba je potekla|Pretekla ponudba/;

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), "horizontal overflow").toBeLessThanOrEqual(1);
}

async function seedSaved(page: Page, productIds: string[]) {
  await page.goto("/domov");
  await page.waitForFunction(() => !!localStorage.getItem("sparko:v2:session-scope"));
  await page.evaluate(
    (saved) =>
      localStorage.setItem(
        "sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"),
        JSON.stringify({ v: 1, saved, conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: true } }),
      ),
    productIds.map((id, i) => ({ productId: id, offerId: offerOf(id), savedAt: 1_700_000_000_000 + i })),
  );
}

/** One saved product per user-facing catalog (first product of its first page), with the phase of its primary offer. */
const SAVED = userFacingCatalogs().map((c) => {
  const productId = productsByPage(c.id).get(pagesWithProducts(c.id)[0])![0];
  const offer = offers.find((o) => o.id === offerOf(productId))!;
  return { productId, phase: offerPhase(offer, NOW) };
});

test(`home at ${TODAY}: honest offer state, one retention notice when due, test-clock label only under a test clock`, async ({ page }) => {
  await page.goto("/domov");
  // The "Testni datum" badge is the honesty label of a test-clock build (useTestClockLabel: never in production).
  if (process.env.E2E_TEST_NOW) await expect(page.getByTestId("demo-date")).toHaveCount(1);
  else await expect(page.getByTestId("demo-date")).toHaveCount(0);
  if (!ANY_SHOPPABLE) {
    await expect(page.getByTestId("home-no-offers")).toContainText("Trenutno ni aktivnih ponudb.");
    await expect(page.getByTestId("retention-notice")).toHaveCount(0);
  } else {
    await expect(page.getByTestId("home-rail")).toBeVisible();
    await expect(page.getByTestId("home-no-offers")).toHaveCount(0);
    if (NOTICE) await expect(page.getByTestId("retention-notice")).toHaveText(NOTICE);
    else await expect(page.getByTestId("retention-notice")).toHaveCount(0);
  }
  // No current offer anywhere -> no red "current" price on the page.
  if (!ANY_CURRENT) await expect(page.locator('main [data-price-pill="now"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});

test(`letak at ${TODAY}: every user-facing catalog shows its printed dates; an expired one is labelled, never current`, async ({ page }) => {
  for (const c of userFacingCatalogs()) {
    await page.goto(`/letak?katalog=${encodeURIComponent(c.id)}`);
    await expect(page.getByTestId("catalog-switch")).toHaveAttribute("data-catalog-id", c.id);
    const validity = page.getByTestId("catalog-validity");
    // formatShortDate uses Intl, which separates day and month with (narrow) no-break spaces, so match any whitespace.
    await expect(validity).toHaveText(/\d{1,2}\.\s*\d{1,2}\.?\s*[–-]\s*\d{1,2}\.\s*\d{1,2}\./);
    const v = catalogValidity(c, NOW);
    const expired = page.getByTestId("catalog-expired");
    if (v.state === "expired") {
      await expect(expired, c.id).toHaveText(v.retained ? v.extra! : "Pretekli katalog");
      if (isRetained(c.id)) await expect(expired, c.id).toHaveText(/^Veljalo do /);
    } else {
      await expect(expired, c.id).toHaveCount(0);
    }
  }
  await noHorizontalOverflow(page);
});

test(`moj katalog at ${TODAY}: saved items carry their phase; nothing past its printed validity is priced as current`, async ({ page }) => {
  await seedSaved(page, SAVED.map((s) => s.productId));
  await page.goto("/moj-katalog");
  await expect(page.getByRole("heading", { name: "Moj katalog", level: 1 })).toBeVisible();
  const rows = page.locator("main ul > li[data-product-id]:not([data-reco-item])");
  await expect(rows).toHaveCount(SAVED.length);
  for (const s of SAVED) {
    const row = page.locator(`main ul > li[data-product-id="${s.productId}"]:not([data-reco-item])`);
    if (s.phase === "current") {
      await expect(row.locator('[data-price-pill="now"]'), s.productId).toHaveCount(1);
      await expect(row, s.productId).not.toContainText(PLAIN_EXPIRED);
    } else {
      await expect(row.locator('[data-price-pill="now"]'), s.productId).toHaveCount(0);
      if (s.phase === "expired-retained") await expect(row, s.productId).toContainText(/veljavnost do/);
      if (s.phase === "expired") await expect(row, s.productId).toContainText(PLAIN_EXPIRED);
    }
  }
  if (!ANY_CURRENT) await expect(page.locator('main [data-price-pill="now"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});

/** A catalog that S6 still served (SPAR 44/26), retired in S7: its viewer data and assets are gone. */
const RETIRED = "spar-4426";
const RETIRED_ASSETS = [`/catalog/${RETIRED}/pages/page-01.webp`, `/catalog/${RETIRED}/thumbs/page-01.webp`, `/catalog/${RETIRED}/katalog.pdf`];

test(`S6 d-5 legacy link to a historical catalog: "not available", assets 404 with a session and 401 without`, async ({ page, playwright }) => {
  expect(isUserFacingCatalog(RETIRED)).toBe(false);
  await page.goto(`/letak?katalog=${RETIRED}&stran=3`);
  await expect(page.getByTestId("catalog-unavailable")).toContainText("Katalog ni več na voljo");
  await expect(page.getByTestId("leaflet-stage")).toHaveCount(0);
  for (const a of RETIRED_ASSETS) expect((await page.request.get(a)).status(), a).toBe(404);
  const anon = await playwright.request.newContext({ baseURL: test.info().project.use.baseURL, storageState: { cookies: [], origins: [] } });
  try {
    for (const a of RETIRED_ASSETS) expect((await anon.get(a, { maxRedirects: 0 })).status(), a).toBe(401);
    // A retained catalog's page is not fetchable without a session either.
    expect((await anon.get(userFacingCatalogs()[0].pages[0].image.src, { maxRedirects: 0 })).status()).toBe(401);
  } finally {
    await anon.dispose();
  }
});

test(`S6 d-1/d-2 copy at ${TODAY}: rail title and welcome promise "aktualni" only while an offer is current`, async ({ page }) => {
  await page.goto("/domov");
  if (ANY_SHOPPABLE) {
    const rail = page.getByTestId("home-rail");
    await expect(rail).toBeVisible();
    await expect(rail.locator("[data-price-pill]").first()).toBeVisible();
    const current = page.getByRole("heading", { level: 2, name: "Aktualni izdelki iz kataloga" });
    // d-1 is about the rail's own cards: the rail shows a subset, so a current offer elsewhere (e.g. the p40 offer valid
    // to 30. 4. 2027) does not make the heading "Aktualni" when every card in the rail is past its printed validity.
    const railHasCurrent = (await rail.locator('[data-price-pill="now"]').count()) > 0;
    if (railHasCurrent) await expect(current).toBeVisible();
    else {
      await expect(current).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 2, name: "Izdelki iz katalogov" })).toBeVisible();
    }
  }
  await page.goto("/");
  await page.evaluate(() => {
    const scope = localStorage.getItem("sparko:v2:session-scope");
    if (scope) localStorage.removeItem("sparko:v2:u:" + scope);
  });
  await page.goto("/");
  const subtitle = page.getByTestId("welcome-subtitle");
  if (ANY_CURRENT) await expect(subtitle).toContainText("Poznam aktualne SPAR kataloge");
  else await expect(subtitle).toContainText("Poznam SPAR kataloge in njihove natisnjene cene");
});

test(`chat at ${TODAY}: asking for this week's offers never prices an expired offer as current`, async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const scope = localStorage.getItem("sparko:v2:session-scope");
    if (scope) localStorage.removeItem("sparko:v2:u:" + scope);
  });
  await page.goto("/");
  const input = page.getByPlaceholder("Vprašaj Sparka o katalogu …");
  await expect(input).toBeVisible();
  // Refill until the app has taken the text (Send enabled): WebKit can drop a fill made before the composer is live.
  await expect(async () => {
    await input.fill("");
    await input.fill("Kaj je ta teden v akciji?");
    await expect(page.locator('form button[data-action="send"]')).toBeEnabled({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await input.press("Enter");
  const reply = page.getByRole("log", { name: "Pogovor s Sparkom" }).locator('[data-role="assistant"]').last();
  await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
  await expect(reply).not.toBeEmpty();
  if (!ANY_SHOPPABLE && E2E_CHAT_V2_MODE !== "all") {
    // The shared reviewer is on V1 unless every account gets V2.
    await expect(reply).toContainText("Trenutno v SPAR katalogih ni aktivnih ponudb");
  }
  if (!ANY_CURRENT) await expect(reply.locator('[data-price-pill="now"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});
