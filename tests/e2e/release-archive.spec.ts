import { expect, test, type Page } from "@playwright/test";
import { E2E_CHAT_V2_MODE } from "./auth-credentials";
import { catalogs, offerOf, pagesWithProducts, productsByPage } from "./catalog-data";

/**
 * Archive mode on the real date (WP0): every catalog in src/data/catalog.json expired by 2026-11-10, so on a build
 * without NEXT_PUBLIC_SPARKO_DEMO_DATE no screen may present an offer as current. Runs on phone, tablet and desktop.
 */
const LAST_VALID_TO = catalogs.map((c) => (c as unknown as { validTo: string }).validTo).sort().reverse()[0];
const TODAY = new Date().toISOString().slice(0, 10);

test.skip(!LAST_VALID_TO || TODAY <= LAST_VALID_TO, `a catalog is still valid today (${TODAY} <= ${LAST_VALID_TO}); archive specs do not apply`);

const EXPIRED = /Ponudba je potekla|Pretekla ponudba/;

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

const SAVED = catalogs.slice(0, 3).map((c) => productsByPage(c.id).get(pagesWithProducts(c.id)[0])![0]);

test("home: honest 'no active offers' notice, no demo-date label, empty discount panel", async ({ page }) => {
  await page.goto("/domov");
  await expect(page.getByTestId("home-no-offers")).toBeVisible();
  await expect(page.getByTestId("home-no-offers")).toContainText("Trenutno ni aktivnih ponudb.");
  await expect(page.getByTestId("demo-date")).toHaveCount(0);
  await noHorizontalOverflow(page);

  await page.getByRole("button", { name: "Kaj je najbolj znižano" }).click();
  await expect(page.getByText("Trenutno ni aktivnih ponudb.", { exact: true }).first()).toBeVisible();
  await noHorizontalOverflow(page);
});

test("letak: the catalog still opens and shows its (past) validity dates", async ({ page }) => {
  await page.goto("/letak");
  const validity = page.getByTestId("catalog-validity");
  await expect(validity).toBeVisible();
  // formatShortDate uses Intl, which separates day and month with (narrow) no-break spaces, so match any whitespace.
  await expect(validity).toHaveText(/\d{1,2}\.\s*\d{1,2}\.?\s*[–-]\s*\d{1,2}\.\s*\d{1,2}\./);
  // An expired catalog is labelled with the catalog picker's wording, never presented as current.
  const expired = page.getByTestId("catalog-expired");
  await expect(expired).toBeVisible();
  await expect(expired).toHaveText("Pretekli katalog");
  await noHorizontalOverflow(page);
});

test("moj katalog: every saved item says its offer ended, none is priced as current", async ({ page }) => {
  await seedSaved(page, SAVED);
  await page.goto("/moj-katalog");
  await expect(page.getByRole("heading", { name: "Moj katalog", level: 1 })).toBeVisible();
  const rows = page.locator("main ul > li[data-product-id]:not([data-reco-item])");
  await expect(rows).toHaveCount(SAVED.length);
  for (let i = 0; i < SAVED.length; i++) await expect(rows.nth(i)).toContainText(EXPIRED);
  await expect(page.locator('main [data-price-pill="now"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});

test("chat: asking for current offers says none are active", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const scope = localStorage.getItem("sparko:v2:session-scope");
    if (scope) localStorage.removeItem("sparko:v2:u:" + scope);
  });
  await page.goto("/");
  const input = page.getByPlaceholder("Vprašaj Sparka o katalogu …");
  await input.fill("Kaj je ta teden v akciji?");
  await input.press("Enter");
  const reply = page.getByRole("log", { name: "Pogovor s Sparkom" }).locator('[data-role="assistant"]').last();
  await expect(page.getByRole("status", { name: "Sparko piše odgovor" })).toHaveCount(0, { timeout: 20_000 });
  if (E2E_CHAT_V2_MODE !== "all") {
    // The shared reviewer is on V1 unless every account gets V2.
    await expect(reply).toContainText("Trenutno v SPAR katalogih ni aktivnih ponudb");
  } else {
    await expect(reply).not.toBeEmpty();
  }
  await expect(reply.locator('[data-price-pill="now"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});
