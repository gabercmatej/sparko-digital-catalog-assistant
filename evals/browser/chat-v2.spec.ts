import { expect, test, type Page, type Request } from "@playwright/test";
import { CONVERSATIONS, type BrowserConversation } from "./conversations";

/**
 * Chat V2 in a real browser against the real provider (see run.ts). For every turn it asserts that V2 handled it:
 * exactly one chat POST, to /api/chat/v2 (never the V1 /api/chat, not even as a fallback), HTTP 200, an SSE stream that
 * ends in `done` (mode "live", or a counted V2 "fallback") and no `error` event, and a non-empty rendered reply. Per conversation: one
 * conversation id across all turns (also across reload / navigation / the Home handoff), one stored conversation, the
 * messages survive a final reload, and no page errors. Turn records go to the "s5-turns" annotation for run.ts.
 */
const STATE = process.env.S5_BROWSER_STATE;
test.use({ storageState: STATE ? JSON.parse(Buffer.from(STATE, "base64").toString("utf8")) : { cookies: [], origins: [] } });

const TURN_TIMEOUT = 120_000;
const chatInput = (page: Page) => page.getByPlaceholder("Vprašaj Sparka o katalogu …");
const homeInput = (page: Page) => page.locator("#home-chat-input");
const log = (page: Page) => page.getByRole("log", { name: "Pogovor s Sparkom" });
const messages = (page: Page) => log(page).locator("[data-role]");
const lastReply = (page: Page) => log(page).locator('[data-role="assistant"]').last();
const typing = (page: Page) => page.getByRole("status", { name: "Sparko piše odgovor" });
const storedConversations = (page: Page) =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("sparko:v2:u:" + localStorage.getItem("sparko:v2:session-scope")) ?? "{}").conversations ?? []).length as number);

type Post = { path: string; conversationId: string | null; turnId: string | null; start: number; end: number | null };
type Sse = { status: number; mode: string | null; error: string | null; textChars: number; blocks: number; catalogMode: string | null };
type Tracker = { posts: Post[]; open: Map<Request, Post>; pageErrors: string[] };
export type TurnRecord = { i: number; user: string; via: "chat" | "home"; paths: string[]; mode: string | null; status: number | null; error: string | null; latencyMs: number | null; replyChars: number; catalogMode: string | null; contentMiss: boolean };

const isChatPost = (r: Request) => r.method() === "POST" && /\/api\/chat(\/v2)?$/.test(new URL(r.url()).pathname);

function parseSse(status: number, body: string): Sse {
  const out: Sse = { status, mode: null, error: null, textChars: 0, blocks: 0, catalogMode: null };
  for (const chunk of body.split("\n\n")) {
    const line = chunk.split("\n").find((l) => l.startsWith("data: "));
    if (!line) continue;
    try {
      const e = JSON.parse(line.slice(6)) as { type: string; text?: string; mode?: string; code?: string; catalogMode?: string };
      if (e.type === "text_delta") out.textChars += e.text?.length ?? 0;
      else if (e.type === "block") out.blocks++;
      else if (e.type === "error") out.error = e.code ?? "error";
      else if (e.type === "done") {
        out.mode = e.mode ?? null;
        out.catalogMode = e.catalogMode ?? null;
      }
    } catch {
      out.error = out.error ?? "unparsable_event";
    }
  }
  return out;
}

function track(page: Page): Tracker {
  const t: Tracker = { posts: [], open: new Map(), pageErrors: [] };
  page.on("pageerror", (e) => t.pageErrors.push(e.message));
  page.on("request", (r) => {
    if (!isChatPost(r)) return;
    let conversationId: string | null = null;
    let turnId: string | null = null;
    try {
      const b = r.postDataJSON() as { conversationId?: string; turnId?: string } | null;
      conversationId = b?.conversationId ?? null;
      turnId = b?.turnId ?? null;
    } catch {
      /* V1 bodies may differ */
    }
    const p: Post = { path: new URL(r.url()).pathname, conversationId, turnId, start: Date.now(), end: null };
    t.posts.push(p);
    t.open.set(r, p);
  });
  const settle = (r: Request) => {
    const p = t.open.get(r);
    if (p) p.end = Date.now();
    t.open.delete(r);
  };
  page.on("requestfinished", settle);
  page.on("requestfailed", settle);
  return t;
}

/**
 * The SSE body is read IN the page: a fetch wrapper tees each V2 POST response (`res.clone()`), so the app still reads
 * its own stream incrementally, and keeps the raw body per turnId on `window.__s5sse`. (CDP's response.text() loses
 * streamed bodies intermittently: "No resource with given identifier".)
 */
async function teeV2(page: Page) {
  await page.addInitScript(() => {
    type Rec = { status: number; body: string; complete: boolean; readError: string | null };
    const w = window as unknown as { __s5sse?: Record<string, Rec>; __s5wrapped?: boolean };
    if (w.__s5wrapped) return;
    w.__s5wrapped = true;
    w.__s5sse = {};
    const orig = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await orig(input, init);
      try {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        if (method === "POST" && new URL(url, location.href).pathname === "/api/chat/v2") {
          let turnId = "?";
          try {
            turnId = String((JSON.parse(String(init?.body)) as { turnId?: string }).turnId ?? "?");
          } catch {
            /* keep "?" */
          }
          const rec: Rec = { status: res.status, body: "", complete: false, readError: null };
          w.__s5sse![turnId] = rec;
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
          })();
        }
      } catch {
        /* never break the app's fetch */
      }
      return res;
    };
  });
}

async function sseFor(page: Page, turnId: string | null): Promise<Sse | null> {
  if (!turnId) return null;
  const get = () => page.evaluate((id) => (window as unknown as { __s5sse?: Record<string, { status: number; body: string; complete: boolean; readError: string | null }> }).__s5sse?.[id] ?? null, turnId);
  await expect.poll(async () => (await get())?.complete ?? false, { timeout: 15_000, message: "teed SSE body complete" }).toBe(true);
  const r = (await get())!;
  const s = parseSse(r.status, r.body);
  if (r.readError) s.error = s.error ?? `read:${r.readError}`;
  return s;
}

async function ask(page: Page, t: Tracker, i: number, turn: BrowserConversation["turns"][number], via: "chat" | "home"): Promise<TurnRecord> {
  const postsBefore = t.posts.length;
  if (via === "home") {
    await homeInput(page).fill(turn.user);
    await homeInput(page).press("Enter");
    await expect(page).toHaveURL(/\/$/);
    await expect(log(page).locator('[data-role="user"]').last()).toContainText(turn.user);
  } else {
    const users = log(page).locator('[data-role="user"]');
    const before = await users.count();
    await chatInput(page).fill(turn.user);
    await chatInput(page).press("Enter");
    await expect(users, "the message was sent").toHaveCount(before + 1);
  }
  await expect.poll(() => t.posts.length, { timeout: TURN_TIMEOUT, message: "a chat request was made" }).toBeGreaterThan(postsBefore);
  await expect(typing(page)).toHaveCount(0, { timeout: TURN_TIMEOUT });
  await expect.poll(() => t.open.size, { timeout: TURN_TIMEOUT }).toBe(0);
  await expect(typing(page)).toHaveCount(0);

  const posts = t.posts.slice(postsBefore);
  const paths = posts.map((p) => p.path);
  const v2 = posts.find((p) => p.path === "/api/chat/v2");
  const s = v2 ? await sseFor(page, v2.turnId) : null;
  const reply = ((await lastReply(page).innerText()) ?? "").trim();
  const rec: TurnRecord = {
    i,
    user: turn.user,
    via,
    paths,
    mode: s?.mode ?? null,
    status: s?.status ?? null,
    error: s?.error ?? null,
    latencyMs: posts[0]?.end != null ? posts[0].end - posts[0].start : null,
    replyChars: reply.length,
    catalogMode: s?.catalogMode ?? null,
    contentMiss: !!turn.expect && !new RegExp(turn.expect, "i").test(reply),
  };
  test.info().annotations.push({ type: "s5-turn", description: JSON.stringify(rec) });

  expect(paths, `turn ${i}: V2 only, no V1 call`).toEqual(["/api/chat/v2"]);
  expect(s?.status, `turn ${i}: HTTP status`).toBe(200);
  expect(s?.error ?? null, `turn ${i}: no error event`).toBeNull();
  // A V2 deterministic fallback is still V2 (no V1 call); it is counted against the < 3 % fallback gate by run.ts.
  expect(["live", "fallback"], `turn ${i}: V2 done event (mode ${s?.mode})`).toContain(s?.mode);
  expect(reply.length, `turn ${i}: rendered reply`).toBeGreaterThan(0);
  return rec;
}

async function settled(page: Page, path: string, input: "chat" | "home") {
  await page.goto(path);
  await expect(input === "chat" ? chatInput(page) : homeInput(page)).toBeVisible();
  await page.waitForLoadState("networkidle");
}

for (const conv of CONVERSATIONS) {
  test(`${conv.id} [${conv.entry}] ${conv.turns[0].user}`, async ({ page }) => {
    test.skip(!STATE, "run through evals/browser/run.ts (it provisions the session)");
    const t = track(page);
    await teeV2(page);
    const b = conv.breakAfter ?? 0;
    let i = 0;

    if (conv.entry === "load") {
      // First message as soon as the composer is usable after a full load: the engine probe may still be in flight.
      await page.goto("/", { waitUntil: "load" });
      await expect(chatInput(page)).toBeEditable();
    } else if (conv.entry === "home") {
      await settled(page, "/domov", "home");
      await ask(page, t, i, conv.turns[i], "home");
      i++;
    } else {
      await settled(page, "/", "chat");
      for (; i <= b; i++) await ask(page, t, i, conv.turns[i], "chat");
      if (conv.entry === "refresh") await page.reload({ waitUntil: "load" });
      else {
        await page.goto("/letak", { waitUntil: "load" });
        await page.goto("/", { waitUntil: "load" });
      }
      await expect(chatInput(page)).toBeEditable();
      await expect(messages(page), `conversation restored after ${conv.entry}`).toHaveCount(2 * i);
    }
    for (; i < conv.turns.length; i++) await ask(page, t, i, conv.turns[i], "chat");

    const ids = new Set(t.posts.map((p) => p.conversationId));
    expect(t.posts.map((p) => p.path).filter((p) => p !== "/api/chat/v2"), "no V1 call in the whole conversation").toEqual([]);
    expect(ids.size, "one conversation id across all turns").toBe(1);
    expect(await storedConversations(page)).toBe(1);
    await page.reload({ waitUntil: "load" });
    await expect(messages(page), "messages survive a reload").toHaveCount(2 * conv.turns.length);
    expect(t.pageErrors, "no page errors").toEqual([]);
  });
}
