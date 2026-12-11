import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { offerOf, pagesWithProducts, primary, productsByPage } from "../e2e/catalog-data";

/**
 * S9 desktop hotfix: balanced three-column default, expanded chat on "Pogovor", logo restores balanced, header order,
 * versioned layout cookie, carousel arrows (chat ProductCarousel + Domov rail). Chromium emulation, mock inference only
 * (run through playwright.visual.config.ts, filtered to this file). Screenshots go to DESKTOP_OUT_DIR when set.
 */
const OUT = process.env.DESKTOP_OUT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });

const ALL = pagesWithProducts(primary.id).flatMap((i) => productsByPage(primary.id).get(i)!);
const SAVED = ALL.slice(0, 3);
const PREV = "Prejšnji izdelki";
const NEXT = "Naslednji izdelki";
/** L-2: the workspace logo link has a Slovenian accessible name (the visible logo is unchanged). */
const LOGO = "SPARko – uravnotežen pogled";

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

async function columns(page: Page) {
  return page.evaluate(() => {
    const w = (sel: string) => {
      const el = document.querySelector(sel);
      return el ? el.getBoundingClientRect().width : -1;
    };
    const c = document.querySelector("textarea#chat-input")?.getBoundingClientRect();
    return {
      left: w('[data-side="left"]'),
      center: w("#main"),
      right: w('[data-side="right"]'),
      docScrollW: document.scrollingElement!.scrollWidth,
      innerWidth,
      composerInView: !!c && c.width > 0 && c.top >= 0 && c.bottom <= innerHeight,
    };
  });
}

const shell = (page: Page) => page.locator("[data-ws]");
const navLinks = (page: Page) => page.getByRole("navigation", { name: "Glavna navigacija" }).getByRole("link");

/**
 * The bar shows the layout mode: exactly `current` (an href) carries aria-current="page" and the green pill, or no
 * item does (null). The pointer is parked away from the bar so :hover cannot paint a pill.
 */
async function expectNavCurrent(page: Page, current: string | null, ctx: string) {
  const vp = page.viewportSize()!;
  await page.mouse.move(vp.width / 2, vp.height - 4);
  const nav = page.getByRole("navigation", { name: "Glavna navigacija" });
  await expect(nav.locator('a[aria-current="page"]'), `${ctx}: aria-current`).toHaveCount(current ? 1 : 0);
  if (current) await expect(nav.locator('a[aria-current="page"]'), `${ctx}: aria-current`).toHaveAttribute("href", current);
  const bgs = await navLinks(page).evaluateAll((as) => as.map((a) => [a.getAttribute("href"), getComputedStyle(a).backgroundColor] as const));
  for (const [href, bg] of bgs) {
    const clear = bg === "rgba(0, 0, 0, 0)" || bg === "transparent";
    expect(clear, `${ctx}: ${href} pill (background ${bg})`).toBe(href !== current);
  }
}

async function expectBalanced(page: Page, ctx: string) {
  await expect(shell(page)).toHaveAttribute("data-mode", "balanced");
  // Grid changes apply on the next layout: poll until the three columns settle.
  await expect
    .poll(async () => {
      const m = await columns(page);
      return Math.max(m.left, m.center, m.right) - Math.min(m.left, m.center, m.right);
    }, { message: `${ctx}: three equal columns (±2 px)` })
    .toBeLessThanOrEqual(2);
  const m = await columns(page);
  expect(m.docScrollW, `${ctx}: document wider than the viewport`).toBeLessThanOrEqual(m.innerWidth);
  return m;
}

async function expectExpanded(page: Page, ctx: string) {
  await expect(shell(page)).toHaveAttribute("data-mode", "expanded");
  const m = await columns(page);
  // Expanded = the S8 grid: the chat is the dominant column, at least 560 px and wider than each side panel.
  expect(m.center, ctx).toBeGreaterThanOrEqual(560);
  expect(m.center, ctx).toBeGreaterThan(m.left);
  expect(m.center, ctx).toBeGreaterThan(m.right);
  expect(m.docScrollW, `${ctx}: document wider than the viewport`).toBeLessThanOrEqual(m.innerWidth);
  return m;
}

/**
 * M-2: every route but "/" keeps the S8 (e7d4b93) grid in either mode: left clamp(300px, 25vw, 480px), right
 * clamp(300px, 23vw, 420px) (or a rail / no right pane), the centre takes the rest.
 */
async function expectS8Grid(page: Page, ctx: string) {
  const vw = page.viewportSize()!.width;
  const clamp = (lo: number, v: number, hi: number) => Math.max(lo, Math.min(v, hi));
  const m = await columns(page);
  const s = await page.evaluate(() => {
    const el = document.querySelector("[data-ws]")!;
    return { width: el.getBoundingClientRect().width, left: el.getAttribute("data-left"), right: el.getAttribute("data-right") };
  });
  if (s.left === "open") expect(Math.abs(m.left - clamp(300, vw * 0.25, 480)), `${ctx}: S8 left ${m.left}`).toBeLessThanOrEqual(2);
  if (s.right === "open") expect(Math.abs(m.right - clamp(300, vw * 0.23, 420)), `${ctx}: S8 right ${m.right}`).toBeLessThanOrEqual(2);
  if (s.left === "open" && s.right === "open") expect(m.center, `${ctx}: centre is the dominant column`).toBeGreaterThan(Math.max(m.left, m.right));
  expect(m.docScrollW, `${ctx}: document wider than the viewport`).toBeLessThanOrEqual(m.innerWidth);
  return { ...m, shellWidth: s.width, leftState: s.left, rightState: s.right };
}

/** Arrow state must match the scroller's real geometry (hidden when nothing overflows). */
async function arrowsConsistent(scroller: Locator, scope: Locator) {
  const g = await scroller.evaluate((el) => ({ x: el.scrollLeft, max: el.scrollWidth - el.clientWidth }));
  const prev = scope.getByRole("button", { name: PREV });
  const next = scope.getByRole("button", { name: NEXT });
  if (g.max <= 1) {
    await expect(prev).toHaveCount(0);
    await expect(next).toHaveCount(0);
    return g;
  }
  await expect(prev).toBeVisible();
  await expect(next).toBeVisible();
  if (g.x > 4) await expect(prev).not.toHaveAttribute("aria-disabled");
  else await expect(prev).toHaveAttribute("aria-disabled", "true");
  if (g.x < g.max - 4) await expect(next).not.toHaveAttribute("aria-disabled");
  else await expect(next).toHaveAttribute("aria-disabled", "true");
  return g;
}

/** Both arrows scroll both ways (mouse and keyboard), disabled at the ends, never on top of a card. */
async function exerciseArrows(page: Page, scope: Locator, ctx: string) {
  const prev = scope.getByRole("button", { name: PREV });
  const next = scope.getByRole("button", { name: NEXT });
  await expect(next, `${ctx}: next arrow`).toBeVisible();
  await expect(prev, `${ctx}: prev arrow`).toBeVisible();
  const id = await next.getAttribute("aria-controls");
  expect(id, `${ctx}: aria-controls`).toBeTruthy();
  expect(await prev.getAttribute("aria-controls")).toBe(id);
  const scroller = page.locator(`[id="${id}"]`);
  await expect(scroller).toHaveCount(1);
  const pos = () => scroller.evaluate((el) => el.scrollLeft);
  const max = await scroller.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(max, `${ctx}: carousel overflows`).toBeGreaterThan(1);

  // Arrows never cover the cards: no overlap with the scroller box.
  const sb = (await scroller.boundingBox())!;
  for (const b of [(await prev.boundingBox())!, (await next.boundingBox())!]) {
    const overlap = b.x < sb.x + sb.width - 0.5 && b.x + b.width > sb.x + 0.5 && b.y < sb.y + sb.height - 0.5 && b.y + b.height > sb.y + 0.5;
    expect(overlap, `${ctx}: arrow overlaps the cards`).toBe(false);
  }

  // Start: prev disabled, next enabled.
  await scroller.evaluate((el) => el.scrollTo({ left: 0, behavior: "instant" as ScrollBehavior }));
  await expect(prev).toHaveAttribute("aria-disabled", "true");
  await expect(next).not.toHaveAttribute("aria-disabled");
  const width = await scroller.evaluate((el) => el.clientWidth);

  // Mouse: about one page forward (85 % of the visible width, snapped to a card edge by scroll-snap; or to the end),
  // never further than one full view so no card is skipped.
  await next.click();
  await expect.poll(pos, { message: `${ctx}: next scrolls` }).toBeGreaterThanOrEqual(Math.min(max, width * 0.6));
  await page.waitForTimeout(400);
  expect(await pos(), `${ctx}: next skipped cards`).toBeLessThanOrEqual(Math.min(max, width));
  await expect(prev).not.toHaveAttribute("aria-disabled");
  // A disabled-looking prev at the start never scrolled backwards; now prev goes back to the start.
  await prev.click();
  await expect.poll(pos, { message: `${ctx}: prev scrolls back` }).toBeLessThanOrEqual(4);
  await expect(prev).toHaveAttribute("aria-disabled", "true");

  // Keyboard: from about two pages before the end (the catalog is long), focus next and press Enter until the end;
  // the arrow stays focusable there, but disabled.
  await scroller.evaluate((el, w) => el.scrollTo({ left: el.scrollWidth - el.clientWidth - 2 * w, behavior: "instant" as ScrollBehavior }), width);
  await expect(next).not.toHaveAttribute("aria-disabled");
  await next.focus();
  for (let i = 0; i < 8 && (await next.getAttribute("aria-disabled")) !== "true"; i++) {
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
  }
  await expect(next).toHaveAttribute("aria-disabled", "true");
  await expect.poll(pos, { message: `${ctx}: reached the end` }).toBeGreaterThanOrEqual(max - 4);
  await expect(next).toBeFocused();
  const atEnd = await pos();
  await page.keyboard.press("Enter"); // disabled: no movement
  await page.waitForTimeout(200);
  expect(await pos()).toBeCloseTo(atEnd, 0);
  // Back with Space on prev, from about two pages after the start.
  await scroller.evaluate((el, w) => el.scrollTo({ left: 2 * w, behavior: "instant" as ScrollBehavior }), width);
  await expect(prev).not.toHaveAttribute("aria-disabled");
  await prev.focus();
  for (let i = 0; i < 8 && (await prev.getAttribute("aria-disabled")) !== "true"; i++) {
    await page.keyboard.press("Space");
    await page.waitForTimeout(400);
  }
  await expect(prev).toHaveAttribute("aria-disabled", "true");
  await expect.poll(pos).toBeLessThanOrEqual(4);
  await expect(next).not.toHaveAttribute("aria-disabled");
  return scroller;
}

const DOCKED = [
  { width: 1280, height: 800 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1720, height: 1000 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
  // Browser zoom: 1920x1080 at 125 % and 150 % (CSS 1536 and 1280 px wide).
  { width: 1536, height: 864, dpr: 1.25, name: "1920x1080@125" },
  { width: 1280, height: 720, dpr: 1.5, name: "1920x1080@150" },
];

for (const vp of DOCKED) {
  const name = vp.name ?? `${vp.width}x${vp.height}`;
  test.describe(`S9 docked ${name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr ?? 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("balanced default, nav order, Pogovor expands, logo restores (no reload, no chat request)", async ({ page }) => {
      await seedSaved(page, SAVED);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      await expect(shell(page)).toHaveAttribute("data-ws", "docked");

      // Header order and the saved-count badge.
      await expect(navLinks(page)).toHaveText(["Domov", "Pogovor", `Moj katalog${SAVED.length}`]);
      await expect(navLinks(page).nth(2).locator(`[aria-label="${SAVED.length} izdelkov"]`)).toBeVisible();
      // Balanced "/": no bar item is current (Pogovor has no pill), so the bar does not claim the expanded chat.
      await expectNavCurrent(page, null, `${name} balanced /`);

      // Balanced: three equal columns, composer visible, every route keeps the document within the viewport.
      const m = await expectBalanced(page, `${name} /`);
      expect(m.composerInView, "composer visible").toBe(true);
      if (OUT && [1440, 1920].includes(vp.width) && !vp.dpr) await page.screenshot({ path: path.join(OUT, `after-${name}-balanced.png`) });
      // M-2: the balanced thirds are for "/" only; the other routes keep the S8 grid and S8 nav state (pathname match).
      // S9 hotfix 2: /domov is a chat route (Domov opened next to the chat, all three columns equal by default).
      await page.goto("/domov");
      await page.waitForLoadState("networkidle");
      await expect(shell(page)).toHaveAttribute("data-chat-route", "true");
      await expect(shell(page)).toHaveAttribute("data-left", "open");
      await expectBalanced(page, `${name} /domov`);
      for (const route of ["/moj-katalog", "/letak"]) {
        await page.goto(route);
        await page.waitForLoadState("networkidle");
        await expect(shell(page)).toHaveAttribute("data-mode", "balanced");
        await expect(shell(page)).not.toHaveAttribute("data-chat-route");
        await expectNavCurrent(page, route === "/letak" ? null : route, `${name} balanced ${route}`);
        const r = await expectS8Grid(page, `${name} balanced ${route}`);
        if (vp.width === 1280 && route === "/letak") {
          // e7d4b93 at 1280: 320 | 660 | 300 (the leaflet's next-page chevron clears the page edge again).
          expect(Math.abs(r.center - 660), `${name} /letak centre ${r.center} vs e7d4b93 660`).toBeLessThanOrEqual(2);
          if (OUT && !vp.dpr) await page.screenshot({ path: path.join(OUT, `after-${name}-letak.png`) });
        }
        if (vp.width === 1280 && route === "/moj-katalog") {
          // e7d4b93 at 1280: Domov 320 | full Moj katalog 960 (no right pane).
          expect(Math.abs(r.left - 320), `${name} /moj-katalog left ${r.left}`).toBeLessThanOrEqual(2);
          expect(Math.abs(r.center - (r.shellWidth - 320)), `${name} /moj-katalog centre ${r.center}`).toBeLessThanOrEqual(2);
        }
      }
      await page.goto("/");
      await page.waitForLoadState("networkidle");

      // A window marker proves the later logo click is a client navigation (no full reload).
      await page.evaluate(() => ((window as unknown as { __s9: number }).__s9 = 42));
      const chatPosts: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && new URL(r.url()).pathname.startsWith("/api/chat")) chatPosts.push(r.url());
      });

      // Pogovor -> expanded (the S8 grid); Pogovor becomes current (aria-current + pill).
      await navLinks(page).nth(1).click();
      await expectExpanded(page, `${name} expanded`);
      await expectNavCurrent(page, "/", `${name} expanded /`);
      await expect(shell(page)).toHaveAttribute("data-mode", "expanded");
      if (OUT && [1440, 1920].includes(vp.width) && !vp.dpr) await page.screenshot({ path: path.join(OUT, `after-${name}-expanded.png`) });

      // S9 hotfix 2: Pogovor focus already makes both side panels rails; the logo: balanced again, same window, no chat request.
      await expect(shell(page)).toHaveAttribute("data-left", "rail");
      await expect(shell(page)).toHaveAttribute("data-right", "rail");
      await page.getByRole("link", { name: LOGO, exact: true }).click();
      // Pogovor loses the pill at once (same render as the mode switch, no reload).
      await expect(page.getByRole("navigation", { name: "Glavna navigacija" }).locator('a[aria-current="page"]')).toHaveCount(0, { timeout: 1000 });
      await expectNavCurrent(page, null, `${name} after logo`);
      await expect(shell(page)).toHaveAttribute("data-left", "open");
      await expect(shell(page)).toHaveAttribute("data-right", "open");
      await expectBalanced(page, `${name} after logo`);
      expect(await page.evaluate(() => (window as unknown as { __s9?: number }).__s9)).toBe(42);
      expect(new URL(page.url()).pathname).toBe("/");
      await expect(page.locator("#chat-input")).toBeVisible();
      expect(chatPosts, "logo click made a chat request").toEqual([]);
    });
  });
}

test.describe("S9 behaviour at 1440x900", () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

  test("mode persists in the versioned cookie; an obsolete S8 value gives balanced; server renders the mode", async ({ page, browser, baseURL, storageState }) => {
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await navLinks(page).nth(1).click();
    await expect(shell(page)).toHaveAttribute("data-mode", "expanded");
    await expect.poll(async () => (await page.context().cookies()).find((c) => c.name === "sparko_ws")?.value).toBe("31010");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expectExpanded(page, "expanded after reload");
    await page.getByRole("link", { name: LOGO, exact: true }).click();
    await expect.poll(async () => (await page.context().cookies()).find((c) => c.name === "sparko_ws")?.value).toBe("31111");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expectBalanced(page, "balanced after reload");

    // Obsolete S8 (three digits) and S9 R1 ("2...") values -> balanced default, rewritten in the v3 format.
    for (const old of ["111", "100", "110", "2111e", "2101b"]) {
      await page.context().addCookies([{ name: "sparko_ws", value: old, url: baseURL! }]);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      await expect(shell(page)).toHaveAttribute("data-left", "open");
      await expect(shell(page)).toHaveAttribute("data-right", "open");
      await expectBalanced(page, `old cookie ${old}`);
      await expect.poll(async () => (await page.context().cookies()).find((c) => c.name === "sparko_ws")?.value).toBe("31111");
    }

    // First render comes from the server. (a) With JavaScript off the server HTML already carries the cookie's mode
    // and the resolved grid (the app wrapper stays hidden until hydration, so boxes are measured in (b), not here).
    for (const [value, mode] of [["31010", "expanded"], ["31111", "balanced"], ["111", "balanced"], ["2111e", "balanced"]] as const) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false, storageState, baseURL });
      await ctx.addCookies([{ name: "sparko_ws", value, url: baseURL! }]);
      const p = await ctx.newPage();
      await p.goto("/");
      const ws = p.locator("[data-ws]");
      await expect(ws).toHaveAttribute("data-ws", "docked");
      await expect(ws).toHaveAttribute("data-mode", mode);
      const cols = (await ws.evaluate((el) => getComputedStyle(el).gridTemplateColumns)).trim();
      if (mode === "balanced") expect(cols, `SSR ${value}`).toBe("minmax(0px, 1fr) minmax(0px, 1fr) minmax(0px, 1fr)");
      else expect(cols, `SSR ${value}`).toMatch(/^56px minmax\(0px, 1fr\) 56px$/);
      // The server renders the bar for the cookie's mode: Pogovor current only when expanded. CSS locators, because the
      // wrapper is hidden until hydration and role queries skip hidden elements.
      await expect(p.locator("[data-ws-bar] nav a"), `SSR nav links ${value}`).toHaveCount(3);
      const cur = p.locator('[data-ws-bar] nav a[aria-current="page"]');
      if (mode === "balanced") await expect(cur, `SSR nav ${value}`).toHaveCount(0);
      else await expect(cur, `SSR nav ${value}`).toHaveAttribute("href", "/");
      await ctx.close();
    }
    // (b) With JavaScript on, the mode attribute never changes during load and hydration (no layout shift).
    for (const [value, mode] of [["31010", "expanded"], ["31111", "balanced"], ["111", "balanced"], ["2111e", "balanced"]] as const) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState, baseURL });
      await ctx.addCookies([{ name: "sparko_ws", value, url: baseURL! }]);
      await ctx.addInitScript(() => {
        const seen: string[] = [];
        (window as unknown as { __modes: string[] }).__modes = seen;
        new MutationObserver((recs) => {
          for (const r of recs) {
            const el = r.target as HTMLElement;
            if (r.type === "attributes" && el.hasAttribute("data-ws")) seen.push(el.getAttribute("data-mode") ?? "none");
            if (r.type === "childList") for (const n of r.addedNodes) if (n instanceof HTMLElement) n.querySelectorAll("[data-ws]").forEach((w) => seen.push(w.getAttribute("data-mode") ?? "none"));
          }
        }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-mode"] });
      });
      const p = await ctx.newPage();
      await p.goto("/");
      await p.waitForLoadState("networkidle");
      await expect(p.locator("[data-ws]")).toHaveAttribute("data-mode", mode);
      const modes = await p.evaluate(() => (window as unknown as { __modes: string[] }).__modes);
      expect(modes.filter((m) => m !== mode), `cookie ${value}: mode changed during load ${modes.join(",")}`).toEqual([]);
      if (mode === "expanded") await expectExpanded(p, `first load ${value}`);
      else await expectBalanced(p, `first load ${value}`);
      await ctx.close();
    }
  });

  test("sending from the Domov composer and from the chat keeps the mode (mock inference)", async ({ page }) => {
    await seedSaved(page, SAVED);
    for (const mode of ["balanced", "expanded"] as const) {
      // S9 hotfix 2: balanced = Domov composer with all three open; "expanded" = Domov focus (Domov alone), where a
      // send from the Domov composer opens the chat column next to it (and keeps Moj katalog a rail).
      await page.goto("/domov");
      await page.waitForLoadState("networkidle");
      if (mode === "expanded") {
        await navLinks(page).nth(0).click();
        await expect(shell(page)).toHaveAttribute("data-center", "rail");
      }
      const domov = page.locator('[data-side="left"] #home-chat-input');
      await domov.fill("Koliko stane zaseka?");
      await domov.press("Enter");
      await expect.poll(() => new URL(page.url()).pathname).toBe("/");
      const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
      await expect(log.locator("[data-product-card]").first()).toBeVisible({ timeout: 30_000 });
      await expect(shell(page)).not.toHaveAttribute("data-center");
      if (mode === "balanced") await expectBalanced(page, "after Domov send");
      else {
        await expect(shell(page)).toHaveAttribute("data-left", "open");
        await expect(shell(page)).toHaveAttribute("data-right", "rail");
      }
      const layout = await shell(page).evaluate((el) => [el.getAttribute("data-left"), el.getAttribute("data-right")].join());
      // And from the chat composer.
      const input = page.locator("#chat-input");
      await input.fill("Kaj je v akciji?");
      await input.press("Enter");
      await expect(page.locator("#chat-input")).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await shell(page).evaluate((el) => [el.getAttribute("data-left"), el.getAttribute("data-right")].join())).toBe(layout);
      const m = await columns(page);
      expect(m.composerInView, "composer visible after send").toBe(true);
      expect(m.docScrollW).toBeLessThanOrEqual(m.innerWidth);
    }
  });
});

// Carousels: smooth scrolling (no reduced motion) at the two main desktop widths, in both modes.
for (const vp of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test.describe(`S9 carousels ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: vp, deviceScaleFactor: 1, reducedMotion: "no-preference", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("chat carousel and Domov rail: arrows scroll both ways, disabled at the ends, recompute on layout change", async ({ page }) => {
      await seedSaved(page, SAVED);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      const chat = page.locator('section[aria-label="Izdelki iz kataloga"]').first();
      const rail = page.locator('[data-side="left"]');
      await expect(chat.locator("[data-mini-card]").first()).toBeVisible();
      await expect(page.locator('[data-testid="home-rail"] [data-mini-card]').first()).toBeVisible();

      for (const mode of ["balanced", "expanded"] as const) {
        if (mode === "expanded") await navLinks(page).nth(1).click();
        await expect(shell(page)).toHaveAttribute("data-mode", mode);
        const chatScroller = await exerciseArrows(page, chat, `chat ${mode}`);
        // Pogovor focus makes Domov a rail: its carousel is exercised in balanced (and wide in desktop-focus.spec.ts).
        const railScroller = mode === "balanced" ? await exerciseArrows(page, rail, `Domov rail ${mode}`) : null;
        if (OUT && mode === "balanced") await page.screenshot({ path: path.join(OUT, `after-${vp.width}-carousels.png`) });
        // Layout change: collapse and reopen the left panel (the chat column resizes); arrows follow the geometry.
        await chatScroller.evaluate((el) => el.scrollTo({ left: el.scrollWidth, behavior: "instant" as ScrollBehavior }));
        const [first, second] = mode === "balanced" ? ["Skrij Domov", "Pokaži Domov"] : ["Pokaži Domov", "Skrij Domov"];
        await page.getByRole("button", { name: first }).click();
        await page.waitForTimeout(300);
        await arrowsConsistent(chatScroller, chat);
        await page.getByRole("button", { name: second }).click();
        await page.waitForTimeout(300);
        await arrowsConsistent(chatScroller, chat);
        if (railScroller) await arrowsConsistent(railScroller, rail);
        const m = await columns(page);
        expect(m.docScrollW).toBeLessThanOrEqual(m.innerWidth);
      }

      // Window resize recomputes too.
      // (Stays docked: arrows are a docked-only feature, see "S9 carousel arrows only when docked".)
      await page.setViewportSize({ width: vp.width - 100, height: vp.height });
      await page.waitForTimeout(300);
      const chatId = await chat.getByRole("button", { name: NEXT }).getAttribute("aria-controls");
      await arrowsConsistent(page.locator(`[id="${chatId}"]`), chat);

      // List change: with a single card nothing overflows and the arrows disappear (not just disabled).
      await page.evaluate((id) => {
        const list = document.getElementById(id!)!;
        while (list.children.length > 1) list.lastElementChild!.remove();
      }, chatId);
      await expect(chat.getByRole("button", { name: NEXT })).toHaveCount(0);
      await expect(chat.getByRole("button", { name: PREV })).toHaveCount(0);
    });
  });
}

// Overlay window (1024-1279): unchanged S8 layout; no mode attribute effect, chat keeps nearly the full width.
for (const vp of [
  { width: 1024, height: 768 },
  { width: 1279, height: 800 },
  // 1366x768 at 125 % zoom = CSS 1093 px wide.
  { width: 1093, height: 614, dpr: 1.25 },
]) {
  test.describe(`S9 overlay ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr ?? 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("overlay layout unchanged: rails beside a full-width chat, logo and Pogovor keep it", async ({ page }) => {
      await seedSaved(page, SAVED);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      await expect(shell(page)).toHaveAttribute("data-ws", "overlay");
      await expect(navLinks(page)).toHaveText(["Domov", "Pogovor", `Moj katalog${SAVED.length}`]);
      const check = async (ctx: string) => {
        const m = await columns(page);
        expect(m.center, ctx).toBeGreaterThanOrEqual(m.innerWidth - 120);
        expect(m.docScrollW, ctx).toBeLessThanOrEqual(m.innerWidth);
        expect(m.composerInView, ctx).toBe(true);
        // Overlay: the chat is the whole centre, so "/" keeps Pogovor current (unchanged from S8).
        await expectNavCurrent(page, "/", ctx);
      };
      await check("overlay /");
      // M-1: overlay keeps the S8 carousel exactly: no arrows, the in-track chevron and the fade edge.
      await expect(page.locator("[data-carousel-arrow]")).toHaveCount(0);
      const chat = page.locator('section[aria-label="Izdelki iz kataloga"]').first();
      await expect(chat.locator("[data-mini-card]").first()).toBeVisible();
      await expect(chat.locator("[data-arrows]")).toHaveCount(0);
      await expect(chat.getByRole("button", { name: NEXT })).toBeVisible();
      expect(await chat.locator(":scope > div").first().evaluate((el) => getComputedStyle(el, "::after").content), "overlay fade").not.toBe("none");
      // Balanced thirds never apply in overlay.
      expect((await shell(page).evaluate((el) => getComputedStyle(el).gridTemplateColumns)).includes("1fr")).toBe(false);
      await navLinks(page).nth(1).click();
      await check("overlay after Pogovor");
      await page.getByRole("link", { name: LOGO, exact: true }).click();
      await check("overlay after logo");
    });
  });
}

// M-1: carousel arrows only in docked mode (>= 1280). 1100 and 1279 are overlay: no arrows anywhere (chat carousel,
// Domov panel); 1280 and wider: arrows on the chat carousel and the Domov rail.
for (const vp of [
  { width: 1100, height: 800 },
  { width: 1279, height: 800 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test.describe(`S9 carousel arrows only when docked ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: vp, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test(vp.width >= 1280 ? "arrows present" : "no arrows", async ({ page }) => {
      await seedSaved(page, SAVED);
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      const chat = page.locator('section[aria-label="Izdelki iz kataloga"]').first();
      await expect(chat.locator("[data-mini-card]").first()).toBeVisible();
      if (vp.width < 1280) {
        await expect(shell(page)).toHaveAttribute("data-ws", "overlay");
        await expect(page.locator("[data-carousel-arrow]")).toHaveCount(0);
        await expect(chat.getByRole("button", { name: PREV })).toHaveCount(0);
        await expect(chat.getByRole("button", { name: NEXT })).toHaveCount(1); // the S8 in-track chevron
        // The Domov overlay panel's rail: no arrows either.
        await page.getByRole("button", { name: "Pokaži Domov" }).click();
        await expect(page.locator('[data-testid="home-rail"] [data-mini-card]').first()).toBeVisible();
        await expect(page.locator("[data-carousel-arrow]")).toHaveCount(0);
        if (OUT && vp.width === 1100) {
          await page.keyboard.press("Escape");
          await page.screenshot({ path: path.join(OUT, `after-${vp.width}x${vp.height}-root.png`) });
        }
      } else {
        await expect(shell(page)).toHaveAttribute("data-ws", "docked");
        await expect(chat.locator('[data-carousel-arrow="prev"]')).toBeVisible();
        await expect(chat.locator('[data-carousel-arrow="next"]')).toBeVisible();
        const rail = page.locator('[data-side="left"]');
        await expect(rail.locator('[data-carousel-arrow="next"]')).toBeVisible();
        if (OUT && vp.width !== 1920) await page.screenshot({ path: path.join(OUT, `after-${vp.width}x${vp.height}-root.png`) });
      }
    });
  });
}

// Phone-width window (1366x768 at 150 % = CSS 911 px) and a phone: no workspace, no carousel arrows.
for (const vp of [
  { width: 911, height: 512, dpr: 1.5 },
  { width: 390, height: 844, dpr: 2 },
]) {
  test.describe(`S9 no workspace ${vp.width}x${vp.height}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("phone composition: no mode, no carousel arrows", async ({ page }) => {
      await seedSaved(page, SAVED);
      for (const route of ["/", "/domov"]) {
        await page.goto(route);
        await page.waitForLoadState("networkidle");
        await expect(page.locator("[data-ws]")).toHaveCount(0);
        await expect(page.locator("[data-mode]")).toHaveCount(0);
        await expect(page.locator("[data-carousel-arrow]")).toHaveCount(0);
        const m = await columns(page);
        expect(m.docScrollW).toBeLessThanOrEqual(m.innerWidth);
      }
    });
  });
}
