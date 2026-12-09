import { expect, test, type Locator, type Page } from "@playwright/test";
import { offerOf, pagesWithProducts, primary, productsByPage } from "./catalog-data";

/**
 * S8 L5 (S7 QA F6): modal focus containment. Tab / Shift+Tab never leave an open dialog, and Escape returns focus to
 * the control that opened it. Keyboard behaviour only: meaningful on the desktop project (touch projects have no Tab key).
 */
const PRODUCT_ID = pagesWithProducts(primary.id).flatMap((i) => productsByPage(primary.id).get(i)!)[0];

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-1440", "keyboard Tab containment is only meaningful with a hardware keyboard (desktop project)");
});

async function seed(page: Page, productIds: string[], path: string) {
  await page.goto("/");
  await page.waitForFunction(() => !!localStorage.getItem("sparko:v2:session-scope"));
  await page.evaluate(
    (saved) =>
      localStorage.setItem(
        "sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"),
        JSON.stringify({ v: 1, saved, conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: true } }),
      ),
    productIds.map((id, i) => ({ productId: id, offerId: offerOf(id), savedAt: 1_700_000_000_000 + i })),
  );
  await page.goto(path);
  await page.waitForLoadState("networkidle"); // hydrated: before that Enter on the trigger does nothing (handlers not attached)
}

/** Tab (and Shift+Tab) repeatedly, asserting focus never leaves `dialog`. */
async function expectContained(page: Page, dialog: Locator) {
  const inside = () => dialog.evaluate((d) => d.contains(document.activeElement));
  expect(await inside(), "focus starts inside the dialog").toBe(true);
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    expect(await inside(), `Tab #${i + 1}`).toBe(true);
  }
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Shift+Tab");
    expect(await inside(), `Shift+Tab #${i + 1}`).toBe(true);
  }
}

test("product sheet (Moj katalog): Tab stays inside, Escape returns focus to the row trigger", async ({ page }) => {
  await seed(page, [PRODUCT_ID], "/moj-katalog");
  const trigger = page.locator(`#izdelek-${PRODUCT_ID}`).getByRole("button").first();
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expectContained(page, dialog);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("leaflet sheet (Izberi katalog): Tab stays inside, Escape returns focus to the switch button", async ({ page }) => {
  await seed(page, [], `/letak?katalog=${primary.id}&stran=1`);
  const trigger = page.getByTestId("catalog-switch");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Izberi katalog" });
  await expect(dialog).toBeVisible();
  await expectContained(page, dialog);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("sidebar menu: Tab stays inside, Escape returns focus to the menu button", async ({ page }) => {
  await seed(page, [PRODUCT_ID], "/moj-katalog");
  const trigger = page.getByRole("button", { name: "Odpri meni" }).first();
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Meni" });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true); // opening focus is applied after a short delay
  await expectContained(page, dialog);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});
