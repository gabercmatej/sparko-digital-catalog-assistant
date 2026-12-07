import { appendFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { CONVERSATIONS, type Conversation } from "./conversations";

/**
 * Full UI flow of the real application for every scripted conversation (see harness.ts for the environment).
 * UI-level assertions only: offline answers are deterministic fallback text, so no wording is checked.
 *
 * Per turn: one POST to /api/chat/v2 (never the V1 /api/chat), HTTP 200 text/event-stream, ends with a `done` event and
 * has no `error` event, offline runs only ever see mode "fallback", a non-empty rendered assistant message, product
 * cards with a price whenever the stream carried a products block, the composer usable again, and (mobile) no
 * horizontal overflow. Per conversation: signed in, no console errors, and every product saved through a card button
 * is listed on /moj-katalog. Every turn is appended to the transcripts JSONL (S7_V2_TRANSCRIPTS).
 */
const STATE = process.env.S7_V2_STATE;
const OFFLINE = process.env.S7_V2_OFFLINE !== "0";
const TRANSCRIPTS = process.env.S7_V2_TRANSCRIPTS;
test.use({ storageState: STATE ? JSON.parse(Buffer.from(STATE, "base64").toString("utf8")) : { cookies: [], origins: [] } });

/**
 * Console errors that are known and benign. Each entry needs a written reason. Empty on purpose: every console error
 * is a failure until someone documents why it is harmless.
 */
const BENIGN_CONSOLE: { pattern: RegExp; reason: string }[] = [];

const TURN_TIMEOUT = 60_000;
const chatInput = (page: Page) => page.getByPlaceholder("Vprašaj Sparka o katalogu …");
const log = (page: Page) => page.getByRole("log", { name: "Pogovor s Sparkom" });
const lastReply = (page: Page) => log(page).locator('[data-role="assistant"]').last();
const typing = (page: Page) => page.getByRole("status", { name: "Sparko piše odgovor" });

type SseEvent = { type: string; [k: string]: unknown };
type Captured = { status: number; contentType: string; body: string; complete: boolean; readError: string | null; startedAt: number; endedAt: number | null };

/** Tees each V2 POST response inside the page (res.clone()) so the app still streams normally. */
async function teeV2(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __s7: Captured[]; __s7wrapped?: boolean; __s7v1: string[] };
    if (w.__s7wrapped) return;
    w.__s7wrapped = true;
    w.__s7 = [];
    w.__s7v1 = [];
    const orig = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const startedAt = Date.now();
      const res = await orig(input, init);
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const path = new URL(url, location.href).pathname;
        if (method === "POST" && path === "/api/chat/v2") {
          const rec: Captured = { status: res.status, contentType: res.headers.get("content-type") ?? "", body: "", complete: false, readError: null, startedAt, endedAt: null };
          w.__s7.push(rec);
          const reader = res.clone().body?.getReader();
          const dec = new TextDecoder();
          void (async () => {
            try {
              for (;;) {
                const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
                if (done) break;
                rec.body += dec.decode(value, { stream: true });
              }
            } catch (e) {
              rec.readError = String((e as Error)?.message ?? e).slice(0, 80);
            }
            rec.complete = true;
            rec.endedAt = Date.now();
          })();
        } else if (method === "POST" && path === "/api/chat") {
          w.__s7v1.push(path);
        }
      } catch {
        /* never break the app's fetch */
      }
      return res;
    };
  });
}

const captured = (page: Page) => page.evaluate(() => (window as unknown as { __s7: Captured[] }).__s7);

function parseEvents(body: string): { events: SseEvent[]; unparsable: number } {
  const events: SseEvent[] = [];
  let unparsable = 0;
  for (const chunk of body.split("\n\n")) {
    const line = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    try {
      events.push(JSON.parse(line.slice(6)) as SseEvent);
    } catch {
      unparsable++;
    }
  }
  return { events, unparsable };
}

/** The rendered answer text without the "Sparko" label and the limited-mode badge. */
async function replyText(reply: Locator): Promise<string> {
  return (await reply.evaluate((el) => {
    const c = el.cloneNode(true) as HTMLElement;
    c.querySelectorAll('[class*="label"], [class*="fallback"]').forEach((n) => n.remove());
    return c.textContent ?? "";
  })).trim();
}

async function expectNoOverflow(page: Page, where: string) {
  const o = await page.evaluate(() => ({ sw: (document.scrollingElement ?? document.documentElement).scrollWidth, iw: window.innerWidth }));
  expect(o.sw, `${where}: horizontal overflow (scrollWidth ${o.sw} > innerWidth ${o.iw})`).toBeLessThanOrEqual(o.iw + 1);
}

async function expectComposerUsable(page: Page, where: string) {
  const input = chatInput(page);
  await expect(typing(page), `${where}: typing indicator gone`).toHaveCount(0);
  await expect(input, `${where}: input editable`).toBeEditable();
  await input.fill("x");
  await expect(page.locator('button[data-action="send"]'), `${where}: send button enabled again`).toBeEnabled();
  await input.fill("");
}

async function saveFirstProduct(page: Page): Promise<string | null> {
  const reply = lastReply(page);
  const card = reply.locator("[data-product-card]").first();
  if (await card.count()) {
    const id = (await card.getAttribute("data-product-card"))!;
    await card.getByRole("button", { name: "Dodaj v Moj katalog" }).click();
    await expect(card.getByRole("button", { name: /V mojem katalogu/ }), "card button flips to the saved state").toBeVisible();
    return id;
  }
  const row = reply.locator("[data-product-row-id]").first();
  if (await row.count()) {
    const id = (await row.getAttribute("data-product-row-id"))!;
    await row.locator("[data-row-header]").click();
    await row.getByRole("button", { name: "Dodaj v Moj katalog" }).click();
    await expect(row.getByRole("button", { name: /V mojem katalogu/ }), "row button flips to the saved state").toBeVisible();
    return id;
  }
  return null;
}

async function turn(page: Page, conv: Conversation, projectName: string, i: number, notes: string[], saved: string[], overflowCheck: boolean) {
  const spec = conv.turns[i];
  const users = log(page).locator('[data-role="user"]');
  const before = await users.count();
  const capturedBefore = (await captured(page)).length;
  const t0 = Date.now();

  if (spec.choice) {
    const chips = lastReply(page).locator('[class*="chips"] button');
    if (!(await chips.count())) {
      notes.push(`turn ${i}: no choice chip offered, tap skipped`);
      return;
    }
    await chips.first().click();
  } else {
    await chatInput(page).fill(spec.user);
    await chatInput(page).press("Enter");
  }
  await expect(users, `turn ${i}: the message was sent`).toHaveCount(before + 1);
  await expect.poll(async () => (await captured(page)).length, { timeout: TURN_TIMEOUT, message: `turn ${i}: a V2 request was made` }).toBeGreaterThan(capturedBefore);
  await expect.poll(async () => (await captured(page))[capturedBefore]?.complete ?? false, { timeout: TURN_TIMEOUT, message: `turn ${i}: the stream completed` }).toBe(true);
  await expect(typing(page), `turn ${i}: typing indicator gone`).toHaveCount(0, { timeout: TURN_TIMEOUT });

  const all = await captured(page);
  const rec = all[capturedBefore];
  const { events, unparsable } = parseEvents(rec.body);
  const sentText = (await users.last().innerText()).trim();
  if (TRANSCRIPTS) {
    appendFileSync(
      TRANSCRIPTS,
      `${JSON.stringify({ conversationId: conv.id, project: projectName, turn: i, user: sentText, viaChip: !!spec.choice, status: rec.status, contentType: rec.contentType, latencyMs: rec.endedAt != null ? rec.endedAt - rec.startedAt : null, wallMs: Date.now() - t0, readError: rec.readError, events })}\n`,
    );
  }

  expect(all.length - capturedBefore, `turn ${i}: exactly one V2 request`).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __s7v1: string[] }).__s7v1.length), `turn ${i}: no V1 /api/chat call`).toBe(0);
  expect(rec.status, `turn ${i}: HTTP status`).toBe(200);
  expect(rec.contentType, `turn ${i}: content type`).toMatch(/text\/event-stream/);
  expect(rec.readError, `turn ${i}: stream read error`).toBeNull();
  expect(unparsable, `turn ${i}: unparsable SSE events`).toBe(0);
  expect(events.some((e) => e.type === "error"), `turn ${i}: error event ${JSON.stringify(events.find((e) => e.type === "error") ?? null)}`).toBe(false);
  const last = events[events.length - 1];
  expect(last?.type, `turn ${i}: stream ends with done`).toBe("done");
  if (OFFLINE) expect(last?.mode, `turn ${i}: offline run must be fallback, never live`).toBe("fallback");

  const reply = lastReply(page);
  await expect(reply, `turn ${i}: assistant message rendered`).toBeVisible();
  expect((await replyText(reply)).length, `turn ${i}: assistant message not empty`).toBeGreaterThan(0);

  const hasProducts = events.some((e) => e.type === "block" && (e.block as { type?: string } | undefined)?.type === "products");
  if (hasProducts) {
    const items = reply.locator("[data-product-card], [data-product-row-id]");
    expect(await items.count(), `turn ${i}: products block renders product cards or rows`).toBeGreaterThanOrEqual(1);
    await expect(items.first().locator("[data-price]").first(), `turn ${i}: price element visible`).toBeVisible();
  }

  if (spec.save) {
    const id = await saveFirstProduct(page);
    if (id) saved.push(id);
    else notes.push(`turn ${i}: no product shown, save skipped`);
  }
  await expectComposerUsable(page, `turn ${i}`);
  if (overflowCheck) await expectNoOverflow(page, `turn ${i}`);
}

for (const conv of CONVERSATIONS) {
  test(`${conv.id} [${conv.tags.join(",")}] ${conv.turns.find((x) => x.user)?.user ?? ""}`, async ({ page }, info) => {
    test.skip(!STATE, "run through evals/browser/v2/harness.ts (it provisions the session)");
    const consoleErrors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    await teeV2(page);

    await page.goto("/", { waitUntil: "load" });
    await expect(page, "signed in: not bounced to the login page").not.toHaveURL(/prijava/);
    await expect(chatInput(page), "chat input visible").toBeVisible();
    await page.waitForLoadState("networkidle");
    const mobile = info.project.name.startsWith("mobile");
    if (mobile) await expectNoOverflow(page, "initial screen");

    const notes: string[] = [];
    const saved: string[] = [];
    for (let i = 0; i < conv.turns.length; i++) await turn(page, conv, info.project.name, i, notes, saved, mobile);
    for (const n of notes) info.annotations.push({ type: "s7-note", description: n });

    if (saved.length) {
      await page.goto("/moj-katalog", { waitUntil: "load" });
      for (const id of saved) await expect(page.locator(`li[data-product-id="${id}"]`), `product ${id} saved through the card is listed on Moj katalog`).toBeVisible();
      if (mobile) await expectNoOverflow(page, "Moj katalog");
    }

    const real = consoleErrors.filter((e) => !BENIGN_CONSOLE.some((b) => b.pattern.test(e)));
    expect(real, "no console errors").toEqual([]);
  });
}
