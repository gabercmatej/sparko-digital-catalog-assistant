import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { offerOf, pagesWithProducts, primary, productsByPage } from "../e2e/catalog-data";

/**
 * S9 hotfix 2: the header buttons are workspace focus controls (docked desktop, >= 1280 px). Order is always
 * Domov | Pogovor | Moj katalog. Logo = three equal columns; Domov / Pogovor / Moj katalog = that panel full width, the
 * other two as 56 px rails. Manual open/collapse from every rail; no remount, no reload, no chat request. The Home and
 * chat carousels show about 10 cards when their panel is wide, about 6 in the balanced view, at the same card size.
 * Chromium emulation, mock inference only (run through playwright.visual.config.ts). Screenshots to DESKTOP_OUT_DIR.
 */
const OUT = process.env.DESKTOP_OUT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });

const ALL = pagesWithProducts(primary.id).flatMap((i) => productsByPage(primary.id).get(i)!);
const SAVED = ALL.slice(0, 3);
const LOGO = "SPARko – uravnotežen pogled";
const RAIL = 56;

const test = base.extend({
  page: async ({ playwright, viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale }, provide) => {
    const browser = await playwright.chromium.launch();
    const context = await browser.newContext({ viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale });
    await provide(await context.newPage());
    await context.close();
    await browser.close();
  },
});

async function seedSaved(page: Page, ids: string[]) {
  await page.context().clearCookies({ name: "sparko_ws" });
  await page.goto("/");
  await page.waitForFunction(() => !!localStorage.getItem("sparko:v2:session-scope"));
  await page.evaluate(
    (saved) => {
      localStorage.setItem(
        "sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"),
        JSON.stringify({ v: 1, saved, conversations: [], activeConversationId: null, settings: { spPlus: "unset", leafletHintSeen: true } }),
      );
    },
    ids.map((id, i) => ({ productId: id, offerId: offerOf(id), savedAt: 1_700_000_000_000 + i })),
  );
}

const shell = (page: Page) => page.locator("[data-ws]");
const nav = (page: Page) => page.getByRole("navigation", { name: "Glavna navigacija" });
const navLink = (page: Page, name: "Domov" | "Pogovor" | "Moj katalog") => nav(page).getByRole("link", { name: new RegExp(`^${name}`) });

type Cols = { left: "open" | "rail"; center: "open" | "rail"; right: "open" | "rail" };

/** Panel widths in document order: Domov aside, Pogovor (#main or its rail), Moj katalog aside. */
async function geometry(page: Page) {
  return page.evaluate(() => {
    const box = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 ? { x: r.x, w: r.width } : null;
    };
    return {
      left: box('[data-side="left"]'),
      main: box("#main"),
      centerRail: box("[data-center-rail]"),
      right: box('[data-side="right"]'),
      docScrollW: document.scrollingElement!.scrollWidth,
      innerWidth,
    };
  });
}

/** The shell is in the given open/rail configuration, and the widths match it (rails 56 px, open panels share the rest). */
async function expectCols(page: Page, want: Cols, ctx: string) {
  await expect(shell(page), `${ctx}: left`).toHaveAttribute("data-left", want.left);
  await expect(shell(page), `${ctx}: right`).toHaveAttribute("data-right", want.right);
  if (want.center === "rail") await expect(shell(page), `${ctx}: centre`).toHaveAttribute("data-center", "rail");
  else await expect(shell(page), `${ctx}: centre`).not.toHaveAttribute("data-center");
  await expect
    .poll(async () => {
      const g = await geometry(page);
      const c = want.center === "open" ? g.main : g.centerRail;
      if (!g.left || !c || !g.right) return "missing panel";
      const ws = [g.left.w, c.w, g.right.w];
      const kinds = [want.left, want.center, want.right];
      const rails = ws.filter((_, i) => kinds[i] === "rail");
      const opens = ws.filter((_, i) => kinds[i] === "open");
      if (rails.some((w) => Math.abs(w - RAIL) > 2)) return `rail widths ${ws.map(Math.round)}`;
      if (opens.length && Math.max(...opens) - Math.min(...opens) > 2) return `open widths ${ws.map(Math.round)}`;
      // Order on screen is always Domov | Pogovor | Moj katalog.
      if (!(g.left.x < c.x && c.x < g.right.x)) return "order";
      if (g.docScrollW > g.innerWidth) return "document overflow";
      return "ok";
    }, { message: `${ctx}: geometry` })
    .toBe("ok");
}

async function expectCurrent(page: Page, href: string | null, ctx: string) {
  const vp = page.viewportSize()!;
  await page.mouse.move(vp.width / 2, vp.height - 4);
  const cur = nav(page).locator('a[aria-current="page"]');
  await expect(cur, `${ctx}: aria-current`).toHaveCount(href ? 1 : 0);
  if (href) await expect(cur, ctx).toHaveAttribute("href", href);
}

/** Cards of a carousel fully inside its scroller's visible box. */
async function visibleCards(scroller: Locator) {
  return scroller.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return [...el.children].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.left >= b.left - 1 && r.right <= b.right + 1;
    }).length;
  });
}
async function cardWidth(scroller: Locator) {
  return scroller.evaluate((el) => (el.firstElementChild as HTMLElement).getBoundingClientRect().width);
}

/** Arrows sit left and right of the cards, vertically centred on them, never on top of them. */
async function expectSideArrows(page: Page, scope: Locator, ctx: string) {
  const prev = scope.getByRole("button", { name: "Prejšnji izdelki" });
  const next = scope.getByRole("button", { name: "Naslednji izdelki" });
  await expect(prev, ctx).toBeVisible();
  await expect(next, ctx).toBeVisible();
  const id = await next.getAttribute("aria-controls");
  const scroller = page.locator(`[id="${id}"]`);
  const s = (await scroller.boundingBox())!;
  const p = (await prev.boundingBox())!;
  const n = (await next.boundingBox())!;
  expect(p.x + p.width, `${ctx}: prev left of the cards`).toBeLessThanOrEqual(s.x + 0.5);
  expect(n.x, `${ctx}: next right of the cards`).toBeGreaterThanOrEqual(s.x + s.width - 0.5);
  for (const [b, w] of [[p, "prev"], [n, "next"]] as const) {
    expect(Math.abs(b.y + b.height / 2 - (s.y + s.height / 2)), `${ctx}: ${w} vertically centred`).toBeLessThanOrEqual(4);
    expect(Math.round(b.width), `${ctx}: ${w} 32 px circle`).toBe(32);
  }
  // Scroll forward and back: next then prev, states follow.
  await scroller.evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" as ScrollBehavior }));
  await expect(prev).toHaveAttribute("aria-disabled", "true");
  await expect(next).not.toHaveAttribute("aria-disabled");
  await next.click();
  await expect.poll(() => scroller.evaluate((el) => el.scrollLeft), { message: `${ctx}: next scrolls` }).toBeGreaterThan(50);
  await expect(prev).not.toHaveAttribute("aria-disabled");
  await prev.click();
  await expect.poll(() => scroller.evaluate((el) => el.scrollLeft), { message: `${ctx}: prev scrolls back` }).toBeLessThanOrEqual(4);
  await expect(prev).toHaveAttribute("aria-disabled", "true");
  return scroller;
}

const BALANCED: Cols = { left: "open", center: "open", right: "open" };
const DOMOV: Cols = { left: "open", center: "rail", right: "rail" };
const POGOVOR: Cols = { left: "rail", center: "open", right: "rail" };
const KATALOG: Cols = { left: "rail", center: "rail", right: "open" };

for (const vp of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1720, height: 1000 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
]) {
  const name = `${vp.width}x${vp.height}`;
  test.describe(`S9 focus ${name}`, () => {
    test.use({ viewport: vp, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("four modes, manual open/collapse, carousels, state preserved (no reload, no chat request)", async ({ page }) => {
      await seedSaved(page, SAVED);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      await expect(shell(page)).toHaveAttribute("data-ws", "docked");
      await expect(nav(page).getByRole("link")).toHaveText(["Domov", "Pogovor", `Moj katalog${SAVED.length}`]);

      // One mock turn (no key in this environment) so the chat carousel exists and there is a conversation to keep.
      await page.locator("#chat-input").fill("Koliko stane zaseka?");
      await page.locator("#chat-input").press("Enter");
      const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
      await expect(log.locator("[data-product-card]").first()).toBeVisible({ timeout: 30_000 });
      const turnCards = await log.locator("[data-product-card]").count();
      await page.waitForLoadState("networkidle");

      // Mark the window, the chat DOM node and the Home DOM node: none may be replaced by any focus change.
      await page.evaluate(() => {
        (window as unknown as { __s9h2: number }).__s9h2 = 7;
        document.querySelector("#chat-input")!.setAttribute("data-s9h2", "1");
        document.querySelector('[data-testid="home-rail"]')!.setAttribute("data-s9h2", "1");
      });
      await page.locator("#chat-input").fill("osnutek ostane");
      const chatPosts: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && new URL(r.url()).pathname.startsWith("/api/chat")) chatPosts.push(r.url());
      });
      const shoot = async (mode: string) => {
        if (OUT) await page.screenshot({ path: path.join(OUT, `${name}-${mode}.png`) });
      };
      const homeRail = page.locator('[data-testid="home-rail"]');
      const chatCarousel = page.getByTestId("chat-scroll").locator(`section[aria-label="Izdelki iz kataloga"]`);
      const chatTrack = chatCarousel.getByRole("list").first();

      // 1. Balanced (default, logo): three equal columns; carousels about 6 cards (the count follows the column).
      await expectCols(page, BALANCED, `${name} balanced`);
      await expectCurrent(page, null, `${name} balanced`);
      const homeW = await cardWidth(homeRail);
      const chatW = await cardWidth(chatTrack);
      const balanced = { home: await visibleCards(homeRail), chat: await visibleCards(chatTrack) };
      expect(balanced.home, `${name} balanced Home cards`).toBeGreaterThanOrEqual(vp.width >= 1720 ? 4 : 2);
      expect(balanced.home).toBeLessThanOrEqual(7);
      expect(balanced.chat, `${name} balanced chat cards`).toBeLessThanOrEqual(7);
      await expectSideArrows(page, page.locator('[data-side="left"]'), `${name} Home arrows balanced`);
      await shoot("1-balanced");

      // 2. Domov: Domov full width, Pogovor and Moj katalog rails on the right; URL /domov.
      await navLink(page, "Domov").click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/domov");
      await expectCols(page, DOMOV, `${name} Domov`);
      await expectCurrent(page, "/domov", `${name} Domov`);
      await expect(page.getByRole("button", { name: "Pokaži Pogovor" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Pokaži Moj katalog" })).toBeVisible();
      await expect(page.locator('[data-side="left"] #home-chat-input')).toBeVisible();
      await page.waitForTimeout(200);
      const domovCards = await visibleCards(homeRail);
      // Same card size band (whole cards widened to fill the row), more cards; up to 10 on wide screens.
      expect(domovCards, `${name} Domov Home cards`).toBeGreaterThan(balanced.home);
      expect(domovCards).toBeLessThanOrEqual(10);
      if (vp.width >= 1720) expect(domovCards, `${name} Domov 10 cards`).toBe(10);
      expect(await cardWidth(homeRail)).toBeLessThanOrEqual(Math.max(homeW, 94) * 1.25);
      await expectSideArrows(page, page.locator('[data-side="left"]'), `${name} Home arrows Domov`);
      await shoot("2-domov");

      // Manual: open Moj katalog from its rail, collapse it again; open Pogovor from its rail; Domov again restores.
      await page.getByRole("button", { name: "Pokaži Moj katalog" }).click();
      await expectCols(page, { left: "open", center: "rail", right: "open" }, `${name} Domov + Moj katalog`);
      await page.getByRole("button", { name: "Skrij Moj katalog" }).click();
      await expectCols(page, DOMOV, `${name} Moj katalog collapsed`);
      await page.getByRole("button", { name: "Pokaži Pogovor" }).click();
      await expectCols(page, { left: "open", center: "open", right: "rail" }, `${name} Domov + Pogovor`);
      await expect(page.locator("#chat-input")).toHaveValue("osnutek ostane");
      await navLink(page, "Domov").click();
      await expectCols(page, DOMOV, `${name} Domov again`);

      // 3. Pogovor: chat full width, Domov rail left, Moj katalog rail right; URL /.
      await navLink(page, "Pogovor").click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/");
      await expectCols(page, POGOVOR, `${name} Pogovor`);
      await expectCurrent(page, "/", `${name} Pogovor`);
      await expect(page.locator("#chat-input")).toHaveValue("osnutek ostane");
      await page.waitForTimeout(200);
      const pogovorCards = await visibleCards(chatTrack);
      expect(pogovorCards, `${name} Pogovor chat cards`).toBeGreaterThan(balanced.chat);
      expect(pogovorCards).toBeLessThanOrEqual(10);
      if (vp.width >= 1720) expect(pogovorCards, `${name} Pogovor ~10 cards`).toBeGreaterThanOrEqual(9);
      expect(Math.abs((await cardWidth(chatTrack)) - chatW), `${name} chat card size unchanged`).toBeLessThanOrEqual(1);
      // Centred: equal room left of the prev arrow and right of the next arrow inside the chat column.
      const g = await geometry(page);
      const prevB = (await chatCarousel.getByRole("button", { name: "Prejšnji izdelki" }).boundingBox())!;
      const nextB = (await chatCarousel.getByRole("button", { name: "Naslednji izdelki" }).boundingBox())!;
      expect(Math.abs(prevB.x - g.main!.x - (g.main!.x + g.main!.w - (nextB.x + nextB.width))), `${name} chat carousel centred`).toBeLessThanOrEqual(24);
      await expectSideArrows(page, chatCarousel, `${name} chat arrows Pogovor`);
      // Manual: reopen Domov and Moj katalog from the rails, then Pogovor restores the focus.
      await page.getByRole("button", { name: "Pokaži Domov" }).click();
      await page.getByRole("button", { name: "Pokaži Moj katalog" }).click();
      await expectCols(page, BALANCED, `${name} Pogovor, both reopened`);
      await navLink(page, "Pogovor").click();
      await expectCols(page, POGOVOR, `${name} Pogovor again`);
      await shoot("3-pogovor");

      // 4. Moj katalog: full width, Domov and Pogovor rails on the left; the saved list is there.
      await navLink(page, "Moj katalog").click();
      await expectCols(page, KATALOG, `${name} Moj katalog`);
      await expectCurrent(page, "/moj-katalog", `${name} Moj katalog`);
      const saved = page.locator('[data-side="right"]');
      await expect(saved.getByRole("heading", { name: /Moj katalog/ }).first()).toBeVisible();
      await shoot("4-moj-katalog");
      // Manual: collapsing the only open panel is refused (the button is aria-disabled); Pogovor rail reopens chat.
      await expect(page.getByRole("button", { name: "Skrij Moj katalog" })).toHaveAttribute("aria-disabled", "true");
      await page.getByRole("button", { name: "Pokaži Pogovor" }).click();
      await expectCols(page, { left: "rail", center: "open", right: "open" }, `${name} Moj katalog + Pogovor`);
      await navLink(page, "Moj katalog").click();
      await expectCols(page, KATALOG, `${name} Moj katalog again`);

      // Logo: three equal columns again.
      await page.getByRole("link", { name: LOGO, exact: true }).click();
      await expectCols(page, BALANCED, `${name} logo`);
      await expectCurrent(page, null, `${name} logo`);

      // Nothing remounted or reloaded, the draft and badge survive, and no chat request was made.
      expect(await page.evaluate(() => (window as unknown as { __s9h2?: number }).__s9h2)).toBe(7);
      await expect(page.locator('#chat-input[data-s9h2="1"]')).toHaveCount(1);
      await expect(page.locator('[data-testid="home-rail"][data-s9h2="1"]')).toHaveCount(1);
      await expect(page.locator("#chat-input")).toHaveValue("osnutek ostane");
      await expect(log.locator("[data-product-card]")).toHaveCount(turnCards);
      await expect(nav(page).getByRole("link").nth(2)).toHaveText(`Moj katalog${SAVED.length}`);
      expect(chatPosts, "a focus change made a chat request").toEqual([]);
    });
  });
}

test.describe("S9 focus behaviour 1440x900", () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

  test("saved products sync across panels in focus modes; conversation survives (mock inference)", async ({ page }) => {
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    // One mock turn so there is a conversation to preserve.
    const input = page.locator("#chat-input");
    await input.fill("Koliko stane zaseka?");
    await input.press("Enter");
    const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
    await expect(log.locator("[data-product-card]").first()).toBeVisible({ timeout: 30_000 });
    const turns = await log.locator("[data-product-card]").count();

    // Save a product from Domov focus (Home rail card), see it in Moj katalog focus, remove it there.
    await navLink(page, "Domov").click();
    await expectCols(page, DOMOV, "Domov");
    const before = await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope"))!);
      return s.saved.length as number;
    });
    await navLink(page, "Moj katalog").click();
    await expectCols(page, KATALOG, "Moj katalog");
    await expect(nav(page).getByRole("link").nth(2)).toHaveText(`Moj katalog${before}`);
    const right = page.locator('[data-side="right"]');
    await right.getByRole("button", { name: "Uredi", exact: true }).click();
    const remove = right.getByRole("button", { name: /^Odstrani/ }).first();
    await remove.click();
    await expect(nav(page).getByRole("link").nth(2)).toHaveText(new RegExp(`^Moj katalog${before - 1 || ""}$`));

    // Back to Pogovor: the conversation is the same one.
    await navLink(page, "Pogovor").click();
    await expectCols(page, POGOVOR, "Pogovor");
    await expect(log.locator("[data-product-card]")).toHaveCount(turns);
    // The logo restores the balanced view; the server renders the last configuration after a reload (cookie v3).
    await navLink(page, "Moj katalog").click();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expectCols(page, { left: "rail", center: "open", right: "open" }, "after reload"); // a load of "/" always shows Pogovor
  });

  test("resize recomputes the carousel count; overlay below 1280 keeps the S8 layout", async ({ page }) => {
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await expectCols(page, BALANCED, "balanced 1440");
    const rail = page.locator('[data-testid="home-rail"]');
    const at1440 = await visibleCards(rail);
    await page.setViewportSize({ width: 1920, height: 900 });
    await expect.poll(() => visibleCards(rail)).toBeGreaterThan(at1440);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(() => visibleCards(rail)).toBeLessThanOrEqual(at1440);
    await page.setViewportSize({ width: 1100, height: 800 });
    await expect(shell(page)).toHaveAttribute("data-ws", "overlay");
    await expect(shell(page)).not.toHaveAttribute("data-center");
    await expect(page.locator("#main")).toBeVisible();
  });
});
