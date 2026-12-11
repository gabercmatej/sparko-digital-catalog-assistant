import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { offerOf, pagesWithProducts, primary, productsByPage } from "../e2e/catalog-data";

/**
 * S8 desktop workspace verification (Chromium emulation, mock inference; run through playwright.visual.config.ts,
 * filtered to this file). Writes screenshots and a metrics JSON to DESKTOP_OUT_DIR.
 * Browser zoom Z at W x H is emulated as a W/Z x H/Z CSS viewport with deviceScaleFactor Z (what Chromium does).
 */
const OUT = process.env.DESKTOP_OUT_DIR;
if (OUT) mkdirSync(OUT, { recursive: true });

type Vp = { name: string; width: number; height: number; dpr: number; expect: "docked" | "overlay" | "mobile" };
const zoom = (w: number, h: number, z: number, e: Vp["expect"]): Vp => ({
  name: `${w}x${h}@${Math.round(z * 100)}`,
  width: Math.round(w / z),
  height: Math.round(h / z),
  dpr: z,
  expect: e,
});
const VIEWPORTS: Vp[] = [
  { name: "1024x768", width: 1024, height: 768, dpr: 1, expect: "overlay" },
  { name: "1279x800", width: 1279, height: 800, dpr: 1, expect: "overlay" },
  { name: "1280x720", width: 1280, height: 720, dpr: 1, expect: "docked" },
  { name: "1280x800", width: 1280, height: 800, dpr: 1, expect: "docked" },
  { name: "1366x768", width: 1366, height: 768, dpr: 1, expect: "docked" },
  { name: "1440x900", width: 1440, height: 900, dpr: 1, expect: "docked" },
  { name: "1720x1000", width: 1720, height: 1000, dpr: 1, expect: "docked" },
  { name: "1920x1080", width: 1920, height: 1080, dpr: 1, expect: "docked" },
  { name: "2560x1440", width: 2560, height: 1440, dpr: 1, expect: "docked" },
  { name: "1366x600", width: 1366, height: 600, dpr: 1, expect: "docked" },
  zoom(1366, 768, 1.25, "overlay"),
  zoom(1366, 768, 1.5, "mobile"),
  zoom(1440, 900, 1.25, "overlay"),
  zoom(1440, 900, 1.5, "mobile"),
  zoom(1440, 900, 2, "mobile"),
  zoom(1920, 1080, 1.25, "docked"),
  zoom(1920, 1080, 1.5, "docked"),
  zoom(1920, 1080, 2, "mobile"),
];

const ALL = pagesWithProducts(primary.id).flatMap((i) => productsByPage(primary.id).get(i)!);
const SAVED = ALL.slice(0, 3);
const MANY = ALL.slice(0, 40);

async function seedSaved(page: Page, ids: string[]) {
  // Panel layout lives in the functional `sparko_ws` cookie: start every test from the default layout.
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

/** Layout facts of the current page: mode, column boxes, overflow, reachability of the composer. */
async function measure(page: Page) {
  return page.evaluate(() => {
    const ws = document.querySelector<HTMLElement>("[data-ws]");
    const box = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), w: Math.round(r.width), y: Math.round(r.y), h: Math.round(r.height) };
    };
    const composer = document.querySelector("textarea");
    const cr = composer?.getBoundingClientRect();
    const se = document.scrollingElement!;
    // Any element whose right edge is beyond the viewport while visible (horizontal overflow / unreachable control).
    const offRight = [...document.querySelectorAll<HTMLElement>("button, a, textarea, input")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        if (el.closest("[hidden], [aria-hidden=true], [inert]")) return false;
        const style = getComputedStyle(el);
        if (style.visibility === "hidden") return false;
        // Inside a horizontally scrolling container (catalog carousels) is reachable by scrolling it.
        let p = el.parentElement;
        while (p) {
          const s = getComputedStyle(p);
          if ((s.overflowX === "auto" || s.overflowX === "scroll") && p.scrollWidth > p.clientWidth) return false;
          p = p.parentElement;
        }
        return r.right > innerWidth + 1 || r.left < -1;
      })
      .map((el) => (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 40));
    return {
      mode: ws?.dataset.ws ?? "mobile",
      left: ws?.dataset.left ?? null,
      right: ws?.dataset.right ?? null,
      innerWidth,
      innerHeight,
      docScrollW: se.scrollWidth,
      docScrollH: se.scrollHeight,
      leftBox: box('[data-side="left"]'),
      centerBox: box("#main"),
      rightBox: box('[data-side="right"]'),
      composer: cr ? { top: Math.round(cr.top), bottom: Math.round(cr.bottom), inView: cr.top >= 0 && cr.bottom <= innerHeight && cr.width > 0 } : null,
      offRight,
    };
  });
}

const test = base.extend({
  page: async ({ playwright, viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale }, provide) => {
    const browser = await playwright.chromium.launch();
    const context = await browser.newContext({ viewport, deviceScaleFactor, storageState, baseURL, reducedMotion, timezoneId, locale });
    await provide(await context.newPage());
    await context.close();
    await browser.close();
  },
});

const metrics: Record<string, unknown> = {};
/** Tab walk limit, and the latest Tab stop at which the composer must be reached from the top of the page. */
const MAX_STOPS = 80;
// S9: was 12. The chat ProductCarousel now has two keyboard-operable arrow buttons (Prejšnji/Naslednji izdelki)
// before the composer when the welcome rail overflows, so the composer can be up to two stops later.
const COMPOSER_MAX_STOP = 14;
test.afterAll(() => {
  if (OUT) writeFileSync(path.join(OUT, "metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
});

for (const vp of VIEWPORTS) {
  test.describe(`viewport ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    test("layout: mode, no horizontal overflow, composer reachable", async ({ page }) => {
      await seedSaved(page, SAVED);
      const shots: Record<string, unknown> = {};
      for (const route of ["/", "/domov", "/moj-katalog", "/letak"]) {
        await page.goto(route);
        await page.waitForLoadState("networkidle");
        if (vp.expect !== "mobile") await expect(page.locator("[data-ws]")).toHaveAttribute("data-ws", vp.expect);
        else await expect(page.locator("[data-ws]")).toHaveCount(0);
        const m = await measure(page);
        shots[route] = m;
        if (OUT) await page.screenshot({ path: path.join(OUT, `${vp.name}${route === "/" ? "-chat" : route.replace("/", "-")}.png`) });
        expect(m.docScrollW, `${route}: document wider than the viewport`).toBeLessThanOrEqual(m.innerWidth);
        expect(m.offRight, `${route}: controls outside the viewport`).toEqual([]);
        if (route === "/" || (route === "/domov" && vp.expect !== "mobile")) {
          expect(m.composer?.inView, `${route}: composer not fully visible`).toBe(true);
        }
        if (vp.expect !== "mobile") {
          // The workspace owns the viewport: the document itself never scrolls vertically (panes scroll inside).
          expect(m.docScrollH, `${route}: document taller than the viewport`).toBeLessThanOrEqual(m.innerHeight);
        }
        if (vp.expect === "overlay" && route === "/") {
          // Overlay mode: only the two collapsed rails sit beside the chat, which keeps nearly the full width.
          expect(m.centerBox!.w).toBeGreaterThanOrEqual(m.innerWidth - 120);
        }
        if (vp.expect === "docked" && (route === "/" || route === "/domov")) {
          // S9 (replaces the S8 "dominant chat column" default): the docked default is balanced, three equal columns
          // (Domov | Pogovor | Moj katalog, within 2 px). The S8 grid is now the expanded mode, which
          // desktop-balanced.spec.ts asserts (chat >= 560 px and wider than each side panel).
          await expect(page.locator("[data-ws]")).toHaveAttribute("data-mode", "balanced");
          const ws = [m.leftBox!.w, m.centerBox!.w, m.rightBox!.w];
          expect(Math.max(...ws) - Math.min(...ws), `${route}: balanced columns ${ws.join("/")}`).toBeLessThanOrEqual(2);
        }
        if (vp.expect === "docked" && route !== "/" && route !== "/domov") {
          // S9 fix 2 (M-2): the balanced thirds are "/" only; every other route keeps the S8 grid (dominant centre).
          expect(m.centerBox!.w, `${route}: S8 centre`).toBeGreaterThan(m.leftBox!.w);
          if (m.rightBox) expect(m.centerBox!.w, `${route}: S8 centre`).toBeGreaterThan(m.rightBox.w);
        }
      }
      metrics[vp.name] = shots;
    });
  });
}

// Direct load, reload and history on every workspace route, docked at the smallest laptop and at 1440, and in overlay.
for (const size of [
  { width: 1280, height: 720, mode: "docked" },
  { width: 1440, height: 900, mode: "docked" },
  { width: 1024, height: 768, mode: "overlay" },
] as const) {
  test.describe(`navigation at ${size.width}x${size.height}`, () => {
    test.use({ viewport: { width: size.width, height: size.height }, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

    const expectRoute = async (page: Page, route: string) => {
      await expect.poll(() => new URL(page.url()).pathname).toBe(route);
      await expect(page.locator("[data-ws]")).toHaveAttribute("data-ws", size.mode);
      const at = async (n: string) => (await page.locator("[data-ws]").getAttribute(n)) ?? "open";
      const layout = [await at("data-left"), await at("data-center"), await at("data-right")].join(" ");
      const centreShown = (await at("data-center")) !== "rail";
      if (centreShown) await expect(page.locator("#main")).toBeVisible();
      else await expect(page.locator("[data-center-rail]")).toBeVisible();
      const nav = page.getByRole("navigation", { name: "Glavna navigacija" });
      // S9 hotfix 2: on the docked chat route an item is current only for its exact focus layout (else none).
      const chatRoute = route === "/" || route === "/domov";
      const focusItem: Record<string, string> = { "open rail rail": "/domov", "rail open rail": "/", "rail rail open": "/moj-katalog" };
      const current = chatRoute && size.mode === "docked" ? focusItem[layout] : route === "/letak" ? null : route;
      if (current === undefined) await expect(nav.locator('a[aria-current="page"]')).toHaveCount(0);
      else if (current) await expect(nav.locator('a[aria-current="page"]')).toHaveAttribute("href", current);
      if (chatRoute && centreShown) await expect(page.locator("#chat-input")).toBeVisible();
      if (route === "/moj-katalog") await expect(page.getByRole("heading", { name: "Moj katalog", level: 1 })).toBeVisible();
      if (route === "/letak") await expect(page.locator('[data-testid="leaflet-stage"]')).toBeVisible();
      const m = await measure(page);
      expect(m.docScrollW, `${route}: document wider than the viewport`).toBeLessThanOrEqual(m.innerWidth);
      expect(m.docScrollH, `${route}: document taller than the viewport`).toBeLessThanOrEqual(m.innerHeight);
    };

    test("direct load, reload, nav links, back/forward on every route", async ({ page }) => {
      await seedSaved(page, SAVED);
      for (const route of ["/", "/domov", "/moj-katalog", "/letak"]) {
        await page.goto(route);
        await page.waitForLoadState("networkidle");
        await expectRoute(page, route);
        await page.reload();
        await page.waitForLoadState("networkidle");
        await expectRoute(page, route);
      }
      await page.goto("/");
      await page.waitForLoadState("networkidle");
      const nav = page.getByRole("navigation", { name: "Glavna navigacija" });
      const visited = ["/"];
      for (const route of ["/domov", "/moj-katalog", "/"]) {
        await nav.locator(`a[href="${route}"]`).click();
        if (route === "/moj-katalog" && size.mode === "docked") {
          // S9 hotfix 2: docked, Moj katalog is a focus layout of the current chat route, not a navigation.
          await expect(page.locator("[data-ws]")).toHaveAttribute("data-center", "rail");
          await expect(page.locator("[data-ws]")).toHaveAttribute("data-right", "open");
          await expectRoute(page, visited[visited.length - 1]);
          continue;
        }
        await expectRoute(page, route);
        visited.push(route);
      }
      for (let i = visited.length - 2; i >= 0; i--) {
        await page.goBack();
        await expectRoute(page, visited[i]);
      }
      for (let i = 1; i < visited.length; i++) {
        await page.goForward();
        await expectRoute(page, visited[i]);
      }
    });
  });
}

test.describe("behaviour at 1440x900", () => {
  test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: "reduce", timezoneId: "Europe/Ljubljana", locale: "sl-SI" });

  // Sum of scrollTop over the vertical scrollers that actually overflow inside a region (pane, chat log, document).
  const scrollState = (page: Page) =>
    page.evaluate(() => {
      const sum = (root: Element | null) =>
        root
          ? [root, ...root.querySelectorAll<HTMLElement>("*")]
              .filter((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1)
              .reduce((a, el) => a + el.scrollTop, 0)
          : -1;
      const overflowing = (root: Element | null) =>
        !!root && [root, ...root.querySelectorAll<HTMLElement>("*")].some((el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
      const L = document.querySelector('[data-side="left"]');
      const R = document.querySelector('[data-side="right"]');
      const C = document.querySelector("#main");
      return { left: sum(L), right: sum(R), center: sum(C), leftOverflows: overflowing(L), rightOverflows: overflowing(R), doc: document.scrollingElement!.scrollTop };
    });
  const wheelOver = async (page: Page, sel: string) => {
    const b = (await page.locator(sel).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height * 0.75);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(400);
  };

  test("panes scroll independently; the document never scrolls", async ({ page }) => {
    // Right pane: a long Moj katalog (40 saved products) must scroll on its own.
    await seedSaved(page, MANY);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[data-side="right"] li[data-product-id]')).toHaveCount(MANY.length);
    const r0 = await scrollState(page);
    expect(r0.rightOverflows).toBe(true);
    await wheelOver(page, '[data-side="right"]');
    const r1 = await scrollState(page);
    expect(r1.right).toBeGreaterThan(r0.right);
    expect(r1.left).toBe(r0.left);
    expect(r1.center).toBe(r0.center);
    expect(r1.doc).toBe(0);

    // Left pane: on a short window (1366x600) Domov no longer fits and must scroll inside its pane.
    await page.setViewportSize({ width: 1366, height: 600 });
    await page.goto("/domov");
    await page.waitForLoadState("networkidle");
    const l0 = await scrollState(page);
    expect(l0.leftOverflows).toBe(true);
    await wheelOver(page, '[data-side="left"]');
    const l1 = await scrollState(page);
    expect(l1.left).toBeGreaterThan(l0.left);
    expect(l1.right).toBe(l0.right);
    expect(l1.center).toBe(l0.center);
    expect(l1.doc).toBe(0);
    metrics["scroll"] = { r0, r1, l0, l1 };
  });

  test("keyboard: tab order, visible focus, collapse/expand both panels, composer reachable", async ({ page }) => {
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    // First stop: the skip link jumps straight to the composer.
    await page.locator("[data-ws]").waitFor({ state: "attached" });
    await page.keyboard.press("Tab");
    const first = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 160) ?? "none");
    await expect(page.getByRole("link", { name: "Skoči na sporočilo za Sparka" }), `first Tab stop was: ${first}`).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#chat-input")).toBeFocused();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.locator("[data-ws]").waitFor({ state: "attached" });

    // Plain Tab walk from the top: every stop shows a focus ring; the composer is reached (position recorded).
    const order: string[] = [];
    let composerAt = -1;
    let noOutline = 0;
    const missing: string[] = [];
    for (let i = 0; i < MAX_STOPS && composerAt < 0; i++) {
      await page.keyboard.press("Tab");
      const f = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        if (!a || a === document.body) return null;
        const ring = (el: Element) => {
          const s = getComputedStyle(el);
          return (s.outlineStyle !== "none" && s.outlineWidth !== "0px") || s.boxShadow !== "none";
        };
        // A pill field may draw the ring on its :focus-within wrapper (Composer .field) instead of the control.
        let wrapRing = false;
        for (let el = a.parentElement, n = 0; el && n < 3 && !wrapRing; el = el.parentElement, n++) wrapRing = el.matches(":focus-within") && ring(el);
        const side = a.closest("[data-side]")?.getAttribute("data-side") ?? (a.closest("#main") ? "center" : a.closest("header") ? "bar" : "other");
        return { tag: a.tagName, label: (a.getAttribute("aria-label") || a.textContent || "").trim().slice(0, 30), side, outline: ring(a) || wrapRing };
      });
      if (!f) continue;
      order.push(`${f.side}:${f.tag}:${f.label}`);
      if (!f.outline) { noOutline++; missing.push(`${i + 1}:${f.side}:${f.tag}:${f.label}`); }
      if (f.tag === "TEXTAREA" && composerAt < 0) composerAt = i + 1;
    }
    metrics["keyboard-1440"] = { composerAt, noOutline, missing, stops: order.length, first40: order.slice(0, 40) };
    expect(composerAt, `tab order (${order.length} stops): ${JSON.stringify(order)}`).toBeGreaterThan(0);
    // Even without the skip link the composer is only a few stops away (bar, then the centre; side panes come after).
    expect(composerAt, `composer is Tab stop ${composerAt}: ${JSON.stringify(order)}`).toBeLessThanOrEqual(COMPOSER_MAX_STOP);
    expect(noOutline, `stops without a focus ring: ${JSON.stringify(missing)}`).toBe(0);

    // Collapse the left panel with the keyboard, then expand it again: focus follows the swapped control.
    const hideLeft = page.getByRole("button", { name: "Skrij Domov" });
    await hideLeft.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-left", "rail");
    await expect(page.getByRole("button", { name: "Pokaži Domov" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-left", "open");
    await expect(page.getByRole("button", { name: "Skrij Domov" })).toBeFocused();

    await page.getByRole("button", { name: "Skrij Moj katalog" }).focus();
    await page.keyboard.press("Space");
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-right", "rail");
    // Remembered across a reload.
    await page.reload();
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-right", "rail");
    if (OUT) await page.screenshot({ path: path.join(OUT, "1440x900-right-collapsed.png") });
    await page.getByRole("button", { name: "Pokaži Moj katalog" }).press("Enter");
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-right", "open");
  });

  test("save/remove sync both ways (Domov panel <-> Moj katalog panel <-> full page)", async ({ page }) => {
    await seedSaved(page, []);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const right = page.locator('[data-side="right"]');
    await expect(right.locator("[data-saved-empty]")).toBeVisible();
    // Save from the Domov panel (left): a rail card opens the product sheet, which has "Dodaj v Moj katalog".
    const card = page.locator('[data-side="left"] [data-mini-card]').first();
    const id = await card.getAttribute("data-product-id");
    await card.locator("button").first().click();
    const sheet = page.getByRole("dialog");
    await sheet.getByRole("button", { name: "Dodaj v Moj katalog" }).first().click();
    await sheet.getByRole("button", { name: "Zapri" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(right.locator(`li[data-product-id="${id}"]`)).toBeVisible();
    await expect(right.locator("[data-total-price]")).toBeVisible();
    await expect(page.locator(`[data-side="left"] [data-mini-card][data-product-id="${id}"]`).first()).toHaveAttribute("data-saved", "true");
    // Remove in the right panel: the Domov card shows "not saved" again.
    await right.getByRole("button", { name: "Uredi" }).click();
    await right.locator(`li[data-product-id="${id}"] button[aria-label^="Odstrani"]`).click();
    await expect(right.locator(`li[data-product-id="${id}"]`)).toHaveCount(0);
    await expect(page.locator(`[data-side="left"] [data-mini-card][data-product-id="${id}"]`).first()).not.toHaveAttribute("data-saved", "true");
    await expect(right.locator("[data-saved-empty]")).toBeVisible();
  });

  test("chat card: save shows in the panel; 'Poglej v SPAR katalogu' opens the leaflet in the centre; back/refresh/direct", async ({ page }) => {
    await seedSaved(page, []);
    await page.goto("/");
    const input = page.locator("#chat-input");
    await input.fill("Koliko stane zaseka?");
    await input.press("Enter");
    const log = page.getByRole("log", { name: "Pogovor s Sparkom" });
    const cardEl = log.locator("[data-product-card]").first();
    await expect(cardEl).toBeVisible({ timeout: 30_000 });
    await cardEl.getByRole("button", { name: "Dodaj v Moj katalog" }).first().click();
    const right = page.locator('[data-side="right"]');
    await expect(right.locator("li[data-product-id]")).toHaveCount(1);
    // Remove from the panel -> the chat card offers "Dodaj" again.
    await right.getByRole("button", { name: "Uredi" }).click();
    await right.locator("li[data-product-id] button[aria-label^=\"Odstrani\"]").click();
    await expect(cardEl.getByRole("button", { name: "Dodaj v Moj katalog" }).first()).toBeVisible();

    await cardEl.getByRole("button", { name: "Poglej v SPAR katalogu" }).first().click();
    await expect(page).toHaveURL(/\/letak/);
    const stage = page.locator('[data-testid="leaflet-stage"]');
    await expect(stage).toBeVisible();
    const sb = (await stage.boundingBox())!;
    const cb = (await page.locator("#main").boundingBox())!;
    expect(sb.x).toBeGreaterThanOrEqual(cb.x - 1);
    expect(sb.x + sb.width).toBeLessThanOrEqual(cb.x + cb.width + 1);
    await expect(page.locator('[data-side="left"]')).toBeVisible();
    if (OUT) await page.screenshot({ path: path.join(OUT, "1440x900-letak-from-chat.png") });
    const letakUrl = page.url();
    await page.reload();
    await expect(stage).toBeVisible();
    await expect(page.locator("[data-ws]")).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await expect(log.locator("[data-product-card]").first()).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(letakUrl);
    await page.goto("/moj-katalog");
    await expect(page.getByRole("heading", { name: "Moj katalog", level: 1 })).toBeVisible();
    await expect(page.locator('[data-side="right"]')).toHaveCount(0);
  });

  test("overlay mode (1024): rail opens a panel over the chat; Esc and scrim close it", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const ws = page.locator("[data-ws]");
    await expect(ws).toHaveAttribute("data-ws", "overlay");
    const show = page.getByRole("button", { name: "Pokaži Moj katalog" });
    await show.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#ws-moj-katalog")).toBeVisible();
    await expect(page.locator("#ws-moj-katalog li[data-product-id]")).toHaveCount(SAVED.length);
    if (OUT) await page.screenshot({ path: path.join(OUT, "1024x768-overlay-right.png") });
    await page.keyboard.press("Escape");
    await expect(page.locator("#ws-moj-katalog")).toBeHidden();
    await expect(show).toBeFocused();
    await page.getByRole("button", { name: "Pokaži Domov" }).click();
    await expect(page.locator("#ws-domov")).toBeVisible();
    if (OUT) await page.screenshot({ path: path.join(OUT, "1024x768-overlay-left.png") });
    await page.mouse.click(900, 400);
    await expect(page.locator("#ws-domov")).toBeHidden();
    await expect(page.locator("#chat-input")).toBeVisible();
  });

  test("overlay mode (1100): #main and the other pane are inert while a panel is open; Esc, scrim and docking clear it", async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const ws = page.locator("[data-ws]");
    await expect(ws).toHaveAttribute("data-ws", "overlay");
    const main = page.locator("#main");
    const left = page.locator('aside[data-side="left"]');
    const right = page.locator('aside[data-side="right"]');
    const show = page.getByRole("button", { name: "Pokaži Moj katalog" });
    // The panel's own close button (in overlay mode the rail button next to it is also labelled "Skrij Moj katalog").
    const close = page.locator("#ws-moj-katalog").getByRole("button", { name: "Skrij Moj katalog" });
    const open = async () => {
      await show.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#ws-moj-katalog")).toBeVisible();
    };
    // Closed: nothing is inert.
    await expect(main).not.toHaveAttribute("inert");
    await expect(left).not.toHaveAttribute("inert");

    // Open: the chat and the other pane (its rail included) are inert; the open pane and the top bar are not.
    await open();
    await expect(main).toHaveAttribute("inert", "");
    await expect(left).toHaveAttribute("inert", "");
    await expect(right).not.toHaveAttribute("inert");
    await expect(page.locator("header[data-ws-bar]")).not.toHaveAttribute("inert");
    await expect(close).toBeFocused();

    // Esc clears it.
    await close.focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("#ws-moj-katalog")).toBeHidden();
    await expect(main).not.toHaveAttribute("inert");
    await expect(left).not.toHaveAttribute("inert");
    await expect(show).toBeFocused();

    // A scrim click clears it.
    await open();
    await expect(main).toHaveAttribute("inert", "");
    await page.locator("[data-ws-scrim]").click({ position: { x: 300, y: 200 } });
    await expect(page.locator("#ws-moj-katalog")).toBeHidden();
    await expect(main).not.toHaveAttribute("inert");
    await expect(left).not.toHaveAttribute("inert");

    // Growing to a docked width clears it (no scrim, both panes docked).
    await open();
    await expect(main).toHaveAttribute("inert", "");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(ws).toHaveAttribute("data-ws", "docked");
    await expect(page.locator("[data-ws-scrim]")).toHaveCount(0);
    await expect(main).not.toHaveAttribute("inert");
    await expect(left).not.toHaveAttribute("inert");
    await expect(right).not.toHaveAttribute("inert");
  });

  test("overlay mode (1100): Tab from the open panel never lands inside #main", async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 });
    await seedSaved(page, SAVED);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await expect(page.locator("[data-ws]")).toHaveAttribute("data-ws", "overlay");
    await page.getByRole("button", { name: "Pokaži Moj katalog" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#ws-moj-katalog")).toBeVisible();
    await expect(page.locator("#ws-moj-katalog").getByRole("button", { name: "Skrij Moj katalog" })).toBeFocused();
    // Forward walk: never the chat, never the inert left pane; the open pane is reached.
    const stops: string[] = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      stops.push(
        await page.evaluate(() => {
          const a = document.activeElement as HTMLElement | null;
          if (!a || a === document.body) return "body";
          const where = a.closest("#main") ? "main" : a.closest("[data-side]")?.getAttribute("data-side") ?? (a.closest("header") ? "bar" : "other");
          return `${where}:${a.tagName}:${(a.getAttribute("aria-label") || a.textContent || "").trim().slice(0, 30)}`;
        }),
      );
    }
    expect(stops.filter((s) => s.startsWith("main:") || s.startsWith("left:")), `tab stops: ${JSON.stringify(stops)}`).toEqual([]);
    expect(stops.some((s) => s.startsWith("right:")), `tab stops: ${JSON.stringify(stops)}`).toBe(true);
  });
});
