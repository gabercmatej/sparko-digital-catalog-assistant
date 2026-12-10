import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";

/**
 * S9 Lead 1 outcome checks for the docked Domov pane (A1-02 whole catalog cards, arrows off the cards, no rail bleed;
 * A1-05 the rail arrow slots never shift the title row; A1-06 the pane fills tall windows). Chromium, mouse, mock
 * inference only (run through playwright.visual.config.ts, filtered to this file). Screenshots go to PANE_OUT_DIR.
 */
const OUT = process.env.PANE_OUT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });

const test = base.extend({
  page: async ({ playwright, viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale }, provide) => {
    const browser = await playwright.chromium.launch();
    const context = await browser.newContext({ viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale });
    await provide(await context.newPage());
    await context.close();
    await browser.close();
  },
});

async function openRoot(page: Page) {
  await page.context().clearCookies({ name: "sparko_ws" });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  await expect(page.locator("[data-ws]").first()).toHaveAttribute("data-ws", "docked");
  const pane = page.locator('aside[data-side="left"]');
  await expect(pane.locator("[data-catalog-card]").first()).toBeVisible();
  await expect(pane.locator('[data-testid="home-rail"] [data-mini-card]').first()).toBeVisible();
  await page.waitForTimeout(300);
  return pane;
}

type Box = { l: number; r: number; t: number; b: number };
const overlaps = (a: Box, b: Box) => a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5;

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1440, height: 1200 },
  { width: 1920, height: 1080 },
  { width: 1920, height: 1200 },
];

for (const vp of VIEWPORTS) {
  test.describe(`S9 L1 Domov pane ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: vp, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("whole catalog cards, arrows off the cards, no rail bleed, pane filled", async ({ page }) => {
      const pane = await openRoot(page);
      if (OUT) await pane.screenshot({ path: path.join(OUT, `pane-${vp.width}x${vp.height}.png`) });

      const g = await pane.evaluate((root) => {
        const box = (el: Element): Box => {
          const r = el.getBoundingClientRect();
          return { l: r.left, r: r.right, t: r.top, b: r.bottom };
        };
        const track = root.querySelector('[data-testid="catalog-carousel"] ul')!;
        const t = box(track);
        const slides = [...track.querySelectorAll("li")].map(box).filter((s) => s.r > t.l + 0.5 && s.l < t.r - 0.5);
        const arrows = [...root.querySelectorAll('[data-testid="catalog-prev"], [data-testid="catalog-next"]')].map(box);
        const rail = root.querySelector('[data-testid="home-rail"]')!;
        let home = rail.parentElement!; // HomeView's .home: the pane's own vertical scroller
        while (home.parentElement && getComputedStyle(home).overflowY !== "auto") home = home.parentElement;
        const railSection = rail.closest("section")!;
        const titleRow = railSection.firstElementChild!;
        return {
          track: t,
          slides,
          arrows,
          rail: box(rail),
          railSection: box(railSection),
          titleRow: box(titleRow),
          column: (() => {
            const c = home.firstElementChild!;
            const cs = getComputedStyle(c);
            const b = box(c);
            return { ...b, l: b.l + parseFloat(cs.paddingLeft), r: b.r - parseFloat(cs.paddingRight) };
          })(),
          top: box(home.querySelector('[data-home-zone="top"]') ?? track),
          home: { ...box(home), scrollH: home.scrollHeight, clientH: home.clientHeight },
        };
      });

      console.log(`PANE ${vp.width}x${vp.height}`, JSON.stringify({ homeH: g.home.clientH, scrollH: g.home.scrollH, top: g.top, band: g.home.b - g.railSection.b, slides: g.slides.length }));
      // A1-02: every catalog card that shows is shown whole (no card cut at the pane edge), and there are at least two.
      expect(g.slides.length, "visible catalog cards").toBeGreaterThanOrEqual(2);
      for (const s of g.slides) {
        expect(s.l, "card cut on the left").toBeGreaterThanOrEqual(g.track.l - 1);
        expect(s.r, "card cut on the right").toBeLessThanOrEqual(g.track.r + 1);
      }
      // A1-02: the catalog arrows never sit on a card.
      for (const a of g.arrows) for (const s of g.slides) expect(overlaps(a, s), "catalog arrow over a card").toBe(false);
      // A1-02: the product rail does not bleed past the pane's content column.
      expect(g.rail.l, "rail bleeds left").toBeGreaterThanOrEqual(g.column.l - 1);
      expect(g.rail.r, "rail bleeds right").toBeLessThanOrEqual(g.column.r + 1);

      // A1-06: no vertical overflow, and the last zone ends near the bottom of the pane (no empty band).
      expect(g.home.scrollH, "pane content overflows").toBeLessThanOrEqual(g.home.clientH + 1);
      expect(g.home.b - g.railSection.b, "empty band under the rail").toBeLessThanOrEqual(48);
      // A1-06: the catalog cards grow with the zone (no gap between the cards and their arrow row).
      expect(g.top.b - g.track.b, "gap under the catalog cards").toBeLessThanOrEqual(44);
      for (const s of g.slides) expect(g.track.b - s.b, "card shorter than its track").toBeLessThanOrEqual(4);
    });

    test("A1-05: rail title row does not shift when the rail stops overflowing", async ({ page }) => {
      const pane = await openRoot(page);
      const row = pane.locator('[data-testid="home-rail"]').locator("xpath=ancestor::section[1]/*[1]");
      const before = (await row.boundingBox())!;
      const title = (await row.locator("h2").boundingBox())!;
      await pane.locator('[data-testid="home-rail"]').evaluate((list) => {
        while (list.children.length > 1) list.lastElementChild!.remove();
      });
      await expect(pane.getByRole("button", { name: "Naslednji izdelki" })).toHaveCount(0);
      await expect(pane.locator("[data-carousel-arrow-slot]")).toHaveCount(2);
      const after = (await row.boundingBox())!;
      const title2 = (await row.locator("h2").boundingBox())!;
      expect(Math.abs(after.height - before.height), "title row height changed").toBeLessThanOrEqual(0.5);
      expect(Math.abs(title2.x - title.x) + Math.abs(title2.y - title.y), "title moved").toBeLessThanOrEqual(0.5);
    });
  });
}
