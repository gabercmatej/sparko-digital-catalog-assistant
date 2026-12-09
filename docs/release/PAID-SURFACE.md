# Paid surface: every script that can spend money

S8 rule: **none of these runs.** Mock inference only. They are listed so a reviewer can see each gate. Nothing here was run to make this table; it is built from the source only.

A key only ever comes from the process env or from a `.env` file. The S8 worktrees have no `.env`. Older worktrees and the main checkout do have one, so never run anything from those.

| Script (npm alias) | What spends | Gate that must be passed | Default model |
|---|---|---|---|
| `evals/run.ts` | V1/V2 answer turns, optional judge | `--live` and `ANTHROPIC_API_KEY`. `SPARKO_PAID_API` is **not** required. `--budget-usd` defaults to 3. | V1 `AI_MODEL ?? claude-haiku-4-5` (line 208). V2: the app default, see below. Judge `claude-haiku-5-5`. |
| `evals/arms.ts` (used by `evals/run.ts`) | per-arm V2 turns | same as `evals/run.ts --live` | the arms set `CHAT_V2_MODEL`/`CHAT_V2_MODEL_ROUTING` to haiku or sonnet (`claude-sonnet-5-5`) |
| `evals/v2/run.ts` (`eval:dev-open`) | live V2 engine and/or LLM judge | `SPARKO_PAID_API=1` + `--engine live --budget-usd N` or `--judge --budget-usd N` (`openPaidGate`, `evals/v2/paid.ts`). Fails closed. | engine: the app default. Judge `claude-haiku-5-5` (`evals/v2/judge.ts:17`). |
| `evals/v2/run-mutations.ts` (`eval:mutations`), `evals/v2/extraction.ts` (`eval:extraction`) | none found in source (no live/budget switch) | none needed | none |
| `evals/browser/run.ts` | a real `next start` on port 3203 using the **`.env` key** | `--budget-usd > 0` only (line 43). **No `SPARKO_PAID_API` gate.** An empty key is deleted (line 70) so that `.env` wins. Weakest gate in the repo. | app default (`CHAT_V2_MODE=internal`) |
| `evals/browser/v2/harness.ts` (`eval:browser`) | the same, V2 | `SPARKO_PAID_API=1` and `--budget-usd`. Otherwise the key is blanked and it runs a deterministic mock. | app default |
| `scripts/chat/compare-live.ts` | side-by-side answers | `SPARKO_PAID_API=1`, `ANTHROPIC_API_KEY` and `0 < --budget-usd ≤ 50`; otherwise exit 2 | each variant: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-opus-5-5` (line 26) |
| `scripts/catalog/extract/vision.py` | vision extraction | `--vision on` with `SPARKO_PAID_API=1` and `--budget-usd > 0` (`check_mode`, line 25). `npm run ingest` always deletes `SPARKO_PAID_API` from the child env (`scripts/ingest/lib/adapters.ts:97`), so ingest cannot turn it on. | set in vision.py (not inventoried) |
| `scripts/perf/chat-route-latency.ts` | nothing: blanks the key (line 67) | n/a | n/a |
| Playwright `test:e2e*`, `scripts/e2e/run.mjs`, `scripts/qa/screens.mjs` | nothing: every server they start has `ANTHROPIC_API_KEY: ""` and `SPARKO_PAID_API: ""`. An empty value survives `.env` loading. | enforced by release-check **j** and `tests/unit/e2e-key-guard.test.ts` | n/a |
| The app itself (`/api/chat`, `/api/chat/v2`) | live chat in production | `ANTHROPIC_API_KEY` set, plus the live quota below | V1 `AI_MODEL ?? claude-haiku-4-5` (`src/lib/assistant/anthropic.ts:18`). V2 `claude-haiku-5-5` (`src/lib/assistant/v2/config.ts:8`). |

## Release-manifest note: production model and ALLOW_UNLIMITED_AI

Production sets `CHAT_V2_MODE`, `ANTHROPIC_API_KEY` and `ALLOW_UNLIMITED_AI`. It does **not** set `CHAT_V2_MODEL`, `CHAT_V2_MODEL_ROUTING` or `AI_MODEL`.

The model follows from that:

- `CHAT_V2_MODEL` is unset, so `src/lib/assistant/v2/config.ts:30` falls back to `V2_DEFAULT_MODEL = "claude-haiku-5-5"` (line 8).
- `CHAT_V2_MODEL_ROUTING` is unset, so it defaults to `haiku` (line 59).
- So **live V2 chat runs on `claude-haiku-5-5`.**
- Any V1 path would use `claude-haiku-4-5` (`anthropic.ts:18`).

Do not change any production variable for S8.

`ALLOW_UNLIMITED_AI` is checked in one place, `src/lib/assistant/ratelimit.ts:130` inside `checkLiveQuota`:

```ts
if (!upstashConfigured(env)) {
  if (prod && env.ALLOW_UNLIMITED_AI !== "true") return { allowed: false, reason: "limiter_not_configured" };
  return { allowed: true };
}
```

- **What it lifts.** It matters only when `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN` are **not** configured. Without the flag, production then **disables live AI entirely**: deterministic answers, response mode "fallback" with a notice. With `ALLOW_UNLIMITED_AI=true`, live AI is allowed **with no per-IP quota**.
- **When Upstash is configured, which is the case in production, the flag has no effect.** The durable per-IP live quota applies: `LIVE_LIMIT = 20` live requests per `LIVE_WINDOW_SECONDS = 600` (ratelimit.ts:18-19), keyed `sparko:ai:<ipHash>:<window>`. An Upstash error fails closed for live AI (`limiter_error`).
- **What it never touches:**
  - the burst limiter: 30 requests a minute per account, durable, with a memory fallback (ratelimit.ts:20, 109);
  - the V2 session-store quota, which is deliberately independent of it (`src/lib/assistant/v2/sessionStoreQuota.ts:7`).
- **Risk.** If the Upstash env ever goes missing in production, the flag turns "live AI off" into "live AI with no quota". It is a safety net that fails open. Keep it in mind for the manifest. No change proposed.
