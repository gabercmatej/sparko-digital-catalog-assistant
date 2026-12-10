import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { offerOf, pagesWithProducts, primary, productsByPage } from "../e2e/catalog-data";

/**
 * Visual guard (S8): phone/tablet ("mobile" group) must render pixel-identically before and after the desktop work;
 * the "desktop" group holds the before-pictures of the desktop viewports. See playwright.visual.config.ts for the env.
 */
const OUT = process.env.VISUAL_OUT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });
const GROUPS = (process.env.VISUAL_GROUPS ?? "mobile,desktop").split(",").map((s) => s.trim());

type Vp = { name: string; width: number; height: number; touch: boolean };
const VIEWPORTS: Record<string, Vp[]> = {
  mobile: [
    { name: "phone-390x844", width: 390, height: 844, touch: true },
    { name: "phone-360x740", width: 360, height: 740, touch: true },
    { name: "tablet-820x1180", width: 820, height: 1180, touch: true },
    { name: "tablet-1180x820", width: 1180, height: 820, touch: true },
  ],
  desktop: [
    { name: "desk-1024x768", width: 1024, height: 768, touch: false },
    { name: "desk-1280x720", width: 1280, height: 720, touch: false },
    { name: "desk-1440x900", width: 1440, height: 900, touch: false },
    { name: "desk-1920x1080", width: 1920, height: 1080, touch: false },
  ],
  // Same-base control (S8 M2 on M3): every viewport here must stay below the workspace gate, so a build with the
  // workspace ON must render byte-for-byte like the same commit built with NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE=off.
  // 1023 px with a mouse is one pixel under the breakpoint; 1180x820 is a landscape tablet (wide, but touch).
  control: [
    { name: "phone-390x844", width: 390, height: 844, touch: true },
    { name: "phone-412x915", width: 412, height: 915, touch: true },
    { name: "tablet-768x1024", width: 768, height: 1024, touch: true },
    { name: "tablet-820x1180", width: 820, height: 1180, touch: true },
    { name: "tablet-1180x820", width: 1180, height: 820, touch: true },
    { name: "mouse-1023x768", width: 1023, height: 768, touch: false },
  ],
};

const SAVED = pagesWithProducts(primary.id).flatMap((i) => productsByPage(primary.id).get(i)!).slice(0, 3);

async function seedSaved(page: Page, ids: string[]) {
  await page.goto("/");
  await page.waitForFunction(() => !!localStorage.getItem("sparko:v2:session-scope"));
  await page.evaluate(
    (saved) =>
      localStorage.setItem(
        "sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"),
        JSON.stringify({ v: 1, saved, conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: true } }),
      ),
    ids.map((id, i) => ({ productId: id, offerId: offerOf(id), savedAt: 1_700_000_000_000 + i })),
  );
}

/** Wait for fonts, in-viewport images and network idle, then let layout settle. */
async function settle(page: Page) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() => Promise.all([...document.images].filter((i) => i.complete).map((i) => i.decode().catch(() => undefined))).then(() => undefined));
  await page.waitForFunction(() =>
    [...document.images].every((img) => {
      if (img.complete) return true;
      const r = img.getBoundingClientRect();
      const off = r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth;
      return img.loading === "lazy" && off;
    }),
  );
  await page.evaluate(() => new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res()))));
  await page.waitForLoadState("networkidle");
}

const SHOT = { animations: "disabled", caret: "hide", fullPage: false } as const;
const MAX_REOPEN = 6;

/**
 * `reopen` (letak only): the big leaflet image is drawn at a fractional offset and Chromium sometimes resamples it
 * slightly differently on a fresh load (two discrete, stable variants, ~50-450 px over the threshold). With `reopen`
 * a fresh load is retried; the comparison itself stays maxDiffPixels 0. When baselines are written, a variant is only
 * accepted once two consecutive fresh loads render byte-identical.
 */
async function shoot(page: Page, group: string, vp: Vp, screen: string, reopen?: () => Promise<void>) {
  await settle(page);
  const file = `${group}-${vp.name}-${screen}.png`;
  const info = test.info();
  if (reopen && info.config.updateSnapshots !== "none" && info.config.updateSnapshots !== "missing") {
    let prev: Buffer | null = null;
    for (let i = 0; i < MAX_REOPEN; i++) {
      const cur = await page.screenshot(SHOT);
      if (prev && prev.equals(cur)) break;
      prev = cur;
      await reopen();
      await settle(page);
    }
    const dest = info.snapshotPath(file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, prev!);
  } else if (reopen) {
    // NB both screenshot checks below: `maxDiffPixels: 0` WITHOUT `threshold: 0`, so Playwright's default per-pixel colour
    // threshold (0.2) still applies; small colour shifts pass. The decisive mobile/tablet evidence is the DOM + computed
    // layout-box equality checks, not this screenshot.
    for (let i = 0; ; i++) {
      try {
        await expect(page).toHaveScreenshot(file, { maxDiffPixels: 0, timeout: 6000, ...SHOT });
        break;
      } catch (e) {
        if (i + 1 >= MAX_REOPEN) throw e;
        await reopen();
        await settle(page);
      }
    }
  } else {
    await expect(page).toHaveScreenshot(file, { maxDiffPixels: 0, ...SHOT });
  }
  if (OUT) {
    // Raw copy of the (by now stable) page, taken after the assertion has waited for two identical frames.
    await page.screenshot({ path: path.join(OUT, file), ...SHOT });
    const dom = await page.evaluate(() => {
      const clone = document.body.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("script").forEach((s) => s.remove());
      return clone.outerHTML.replace(/>\s+</g, ">\n<").trim();
    });
    writeFileSync(path.join(OUT, file.replace(/\.png$/, ".dom.txt")), dom + "\n");
  }
}

// Every test gets its own browser process: the process-wide image decode/raster caches otherwise make big leaflet
// images resample differently from one test to the next (1-450 px noise). Context options come from test.use() below.
const test = base.extend({
  page: async ({ playwright, viewport, deviceScaleFactor, isMobile, hasTouch, reducedMotion, timezoneId, locale, storageState, baseURL }, provide) => {
    const browser = await playwright.chromium.launch();
    const context = await browser.newContext({ viewport, deviceScaleFactor, isMobile, hasTouch, reducedMotion, timezoneId, locale, storageState, baseURL });
    await provide(await context.newPage());
    await context.close();
    await browser.close();
  },
});
for (const group of GROUPS) {
  for (const vp of VIEWPORTS[group] ?? []) {
    test.describe(`${group} ${vp.name}`, () => {
      test.use({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 1,
        isMobile: vp.touch,
        hasTouch: vp.touch,
        reducedMotion: "reduce",
        timezoneId: "Europe/Ljubljana",
        locale: "sl-SI",
      });

      // Client clock frozen (sidebar shows "Danes, HH:MM" of the conversation); the server clock is E2E_TEST_NOW.
      test.beforeEach(async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-12-09T10:00:00+01:00"));
      });

      test("media", async ({ page }) => {
        await page.goto("/domov");
        const m = await page.evaluate(() => ({
          hover: matchMedia("(hover: hover)").matches,
          anyHover: matchMedia("(any-hover: hover)").matches,
          pointerFine: matchMedia("(pointer: fine)").matches,
          pointerCoarse: matchMedia("(pointer: coarse)").matches,
          anyPointerFine: matchMedia("(any-pointer: fine)").matches,
          innerWidth,
          innerHeight,
        }));
        if (OUT) writeFileSync(path.join(OUT, `media-${group}-${vp.name}.json`), JSON.stringify(m, null, 2) + "\n");
        console.log(`MEDIA ${group} ${vp.name} ${JSON.stringify(m)}`);
        if (group === "control") {
          // The control only means something below the workspace gate (min-width 1024 + hover + fine pointer).
          const gate = await page.evaluate(() => matchMedia("(min-width: 1024px) and (hover: hover) and (pointer: fine)").matches);
          expect(gate, `${vp.name} must be below the workspace gate`).toBe(false);
          await expect(page.locator("[data-ws]")).toHaveCount(0);
        }
      });

      test("domov", async ({ page }) => {
        await page.goto("/domov");
        await expect(page.locator("[data-testid=home-rail] [data-mini-card]").first()).toBeVisible();
        await shoot(page, group, vp, "domov");
      });

      test("letak", async ({ page }) => {
        // The first-open swipe hint (timed overlay, LeafletView.claimSwipeHint) is non-deterministic: mark it seen for this session.
        await page.addInitScript(() => sessionStorage.setItem("sparko:swipeHintSeen", "1"));
        await page.goto("/letak");
        await expect(page.locator('[data-testid="leaflet-stage"] > img')).toBeVisible();
        await shoot(page, group, vp, "letak", async () => {
          await page.reload();
          await expect(page.locator('[data-testid="leaflet-stage"] > img')).toBeVisible();
        });
      });

      test("chat", async ({ page }) => {
        await page.goto("/");
        await page.evaluate(() => localStorage.clear());
        await page.goto("/");
        const input = page.getByPlaceholder("Vprašaj Sparka o katalogu …");
        await input.fill("Koliko stane zaseka?");
        await input.press("Enter");
        const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
        const reply = log.locator('[data-role="assistant"]').last();
        await expect(reply).toBeVisible({ timeout: 30_000 });
        await expect(reply).not.toContainText("Sparko piše", { timeout: 30_000 });
        await expect(log.locator("[data-product-card]").first()).toBeVisible();
        await shoot(page, group, vp, "chat");
      });

      test("moj-katalog-empty", async ({ page }) => {
        await page.goto("/moj-katalog");
        await expect(page.getByRole("heading", { name: "Moj katalog", level: 1 })).toBeVisible();
        await shoot(page, group, vp, "moj-katalog-empty");
      });

      test("moj-katalog-saved", async ({ page }) => {
        await seedSaved(page, SAVED);
        await page.goto("/moj-katalog");
        await expect(page.locator("main ul > li[data-product-id]:not([data-reco-item])")).toHaveCount(SAVED.length);
        await shoot(page, group, vp, "moj-katalog-saved");
      });

      test("product-sheet", async ({ page }) => {
        await page.goto("/domov");
        await page.locator("[data-testid=home-rail] [data-mini-card] button").first().click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await expect(page.getByRole("dialog").locator("[data-retailer]")).toHaveCount(1);
        await shoot(page, group, vp, "product-sheet");
      });
    });
  }
}
