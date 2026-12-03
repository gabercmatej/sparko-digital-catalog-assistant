# INTERFACE — Release / Integration (Lead 1)

Branch `release/v4-chat-v2`, base `b266e90`. What other leads and the architect need to know about the access gate,
session store, quotas, client behaviour and E2E harness. Nothing here changes `contracts.ts`.

## 1. Server-side access to Chat V2

Module `src/lib/assistant/v2/access.ts`. It is pure: it reads only the account and env object it is given.

| `CHAT_V2_MODE` | Who gets V2 |
|---|---|
| `off` | nobody. This is also the result when the mode is unset in production, and for any unknown value (fail closed). |
| `internal` | admin accounts, plus usernames in `CHAT_V2_INTERNAL` |
| `allowlist` | everyone in `internal`, plus usernames in `CHAT_V2_ALLOWLIST` |
| `all` | every authenticated account |

- `CHAT_V2_ENABLED=1` only works when `CHAT_V2_MODE` is unset and `NODE_ENV !== "production"` (it means `all`). In production it is ignored.
- List entries are separated by commas, semicolons or whitespace. They are matched with `foldUsername` from auth (NFKD, combining marks removed, trimmed, lower case), so `Žiga` and `ziga` are the same account.
- `resolveChatEngine(account, env) → "v2" | "v1"`. With no account, the result is `"v1"`.
- `isV2Enabled(env)` in `config.ts` is `resolveV2Mode(env) !== "off"`.

### Endpoints (`src/app/api/chat/v2/handler.ts`)

**`GET /api/chat/v2` (the probe)**
1. 404 when the mode is `off`.
2. The auth 401/redirect when signed out.
3. Otherwise `{ "engine": "v2" | "v1", "enabled": boolean }`, sent with `Cache-Control: no-store`.

**`POST /api/chat/v2`** applies its gates in this order:
1. mode `off` → 404
2. no session → 401
3. `resolveChatEngine` is not `"v2"` → 404
4. burst limit → 429 with `code: "rate_limited"`
5. body over 32 KB → 413; invalid body → 400 (`code: "bad_request"`)
6. daily live quota: over quota runs the deterministic offline engine (`offlineReason: "quota"`), so no model call is made
7. SSE stream of `EngineEvent`s

Request body: `{ conversationId, turnId, text, history?, savedProductIds?, spPlus?, uiEvent? }`.
- `conversationId` and `turnId` must match `/^[A-Za-z0-9_-]{1,80}$/`.
- `text` is at most 1000 characters.
- `history` keeps the last 24 entries, each truncated to 4000 characters.

No query parameter, header, cookie, body field or client storage value is an input to the gate. E2E covers this in `release-v2.spec.ts` under "nothing the client sends can grant V2".

## 2. Session state and quotas (namespace `sparko:chat2:` only)

**State store**
- `sessionStoreUpstash.ts` holds `UpstashSessionStore`.
- Keys are `sparko:chat2:state:<userId>:<conversationId>`, with a 24 h TTL.
- Writes are compare-and-set on `v` through a Lua script.
- `selectSessionStore(env)` uses Upstash when `UPSTASH_REDIS_REST_URL`/`TOKEN` (or `KV_REST_API_*`) are set. Otherwise it uses the in-memory store.
- `CHAT_V2_STORE_PREFIX` can override the prefix. A prefix that starts with `sparko:v2:` or does not end in `:` is rejected and falls back to `sparko:chat2:`.

**Daily quotas** (`sessionStoreQuota.ts`)
- Counters live at `sparko:chat2:quota:u:<userId>:<day>` and `sparko:chat2:quota:g:<day>`. The day is the Europe/Ljubljana calendar date, and counters have a 48 h TTL.
- Defaults are `CHAT_V2_DAILY_USER_LIMIT=40` and `CHAT_V2_DAILY_GLOBAL_LIMIT=1500`.
- With no store in production, quota fails closed (`not_configured`), so the engine runs in deterministic mode. A store error also fails closed.
- The quotas are independent of `ALLOW_UNLIMITED_AI`.

Nothing in this code reads, writes, scans or deletes `sparko:v2:*`, the production auth namespace.

## 3. Client (`src/components/chat/v2/chatV2.ts`)

**Engine choice**
- The engine comes from the probe only: V2 is used only when the probe returns `engine: "v2"`.
- A 404, an error, or `"v1"` means V1 (`/api/chat`).

**When V2 fails, per turn**

| What happens | Result |
|---|---|
| Error event, non-2xx status, network failure, or a stream that ends without `done`, before the first text token | The same turn is re-sent to V1 into the same placeholder. There is no retry button and no duplicate message. |
| `rate_limited` or `bad_request` | Shown as an error. These do not fall back. |
| Error after text has streamed | The text is kept and a short failure line is added. No V1 call is made. |

**Archive marker**
- On `done`, `catalogMode` and `archive` are stored on the message.
- `ProductsBlock` then renders `data-archive` and a single caption, `p[data-archive-marker]`: "Arhiv: ponudba iz kataloga, ki je veljal <from – to>". When no window is given it reads "… iz poteklega kataloga".
- The marker survives a reload because it is stored with the message.

**Storage**
- Conversations stay in browser `localStorage` under `sparko:v2:u:<session-scope>`. This is client storage, not Upstash.
- They are per account: one browser with two accounts shares nothing (covered by E2E).

## 4. E2E harness (Playwright)

Projects:

| Project | Viewport | Runs |
|---|---|---|
| `mobile-390` | 390×844 | all specs |
| `tablet-768` | 768×1024 | `release-*.spec.ts` |
| `desktop-1440` | 1440×900 | `release-*.spec.ts` |
| `webkit-iphone` | (unchanged) | `-mobile` specs |

**Server**
- A local production build with a fake in-memory Upstash on port 3199.
- `ANTHROPIC_API_KEY=""`, so V2 streams its deterministic offline answer and no paid calls are made.
- `CHAT_V2_MODE` is set from `E2E_CHAT_V2_MODE` (default `internal`).
- `CHAT_V2_INTERNAL=e2e-v2-internal` and `CHAT_V2_ALLOWLIST=""`.

**Accounts** are throwaway, provisioned in the fake store by `auth.setup.ts`:
- `e2e-reviewer`, the shared session
- `e2e-admin`
- `e2e-v2-internal`, a reviewer listed in `CHAT_V2_INTERNAL`

Real reviewer accounts and activation links are never used. The brief mentioned the demo login from `.env.local`; the harness uses these fake accounts against a fake store instead, so tests never touch a real store.

**Provider failures** are simulated by serving SSE bodies through `page.route`. Only POST is mocked; the probe still reaches the real server.

**Specs**
- `tests/e2e/release-v2.spec.ts`: access gate per account, spoofing attempts, signed-out access, the engine in the UI, the real offline V2 stream, the mocked archive and current streams, the three fallback-to-V1 cases, an error after the first token, and per-account storage isolation.
- `tests/e2e/release-archive.spec.ts`: skips itself while any catalog is still valid. After 2026-11-10 it checks Home, Letak, Moj katalog and Chat for honest archive behaviour and for horizontal overflow.

**Running it**
- `E2E_PORT=3200 [E2E_CHAT_V2_MODE=off|internal|all] npx playwright test --project=setup --project=mobile-390 --project=tablet-768 --project=desktop-1440 release-`
- Run `npm run build` first. `next start` uses whatever `.next` exists.
