# Paid surface: every script that can spend money

S8 rule: **none of these runs.** Mock inference only. They are listed so a reviewer can see each gate. Nothing here was run to make this table; it is built from the source only.

A key only ever comes from the process env or from a `.env` file. The S8 worktrees have no `.env`. Older worktrees and the main checkout do have one, so never run anything from those.

| Script (npm alias) | What spends | Gate that must be passed | Default model |
|---|---|---|---|
| `evals/run.ts` | V1/V2 answer turns, optional judge | S9 A5-02: `--live` or `--judge` needs `SPARKO_PAID_API=1` AND an explicit `--budget-usd` (`openPaidGate`), checked before any SDK client is built; otherwise exit 2. No `.env` is read; no default budget. | V1 `AI_MODEL ?? claude-haiku-4-5` (line 208). V2: the app default, see below. Judge `claude-haiku-5-5`. |
| `evals/arms.ts` (used by `evals/run.ts`) | per-arm V2 turns | same as `evals/run.ts --live` | the arms set `CHAT_V2_MODEL`/`CHAT_V2_MODEL_ROUTING` to haiku or sonnet (`claude-sonnet-5-5`) |
| `evals/v2/run.ts` (`eval:dev-open`) | live V2 engine and/or LLM judge | `SPARKO_PAID_API=1` + `--engine live --budget-usd N` or `--judge --budget-usd N` (`openPaidGate`, `evals/v2/paid.ts`). Fails closed. | engine: the app default. Judge `claude-haiku-5-5` (`evals/v2/judge.ts:17`). |
| `evals/v2/run-mutations.ts` (`eval:mutations`), `evals/v2/extraction.ts` (`eval:extraction`) | none found in source (no live/budget switch) | none needed | none |
| `evals/browser/run.ts` | a real `next start` on port 3203 using the process-env key | S9 A5-02: `SPARKO_PAID_API=1` AND `--budget-usd > 0` (`openPaidGate`), checked before any build, store or server; otherwise exit 2. An absent key is passed as `""`, so a `.env` file can never supply one. | app default (`CHAT_V2_MODE=internal`) |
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

`ALLOW_UNLIMITED_AI` is checked in one place, `checkLiveQuota` in `src/lib/assistant/ratelimit.ts`. Since S9 A5-01 (F-01):

```ts
if (!store) {
  if (env.NODE_ENV !== "production" && env.ALLOW_UNLIMITED_AI === "true") return { allowed: true };
  return { allowed: false, reason: "limiter_not_configured" };
}
```

- **Store names.** The store is resolved through the auth layer (`getStore` / `storeCredentials`), so the production names `KV_REST_API_URL`/`KV_REST_API_TOKEN` count. Before A5-01 only `UPSTASH_REDIS_REST_*` counted, so in production (KV_* plus `ALLOW_UNLIMITED_AI`) the V1 quota was bypassed.
- **What a V1 live call needs now:** the per-IP window (`LIVE_LIMIT = 20` per `LIVE_WINDOW_SECONDS = 600`, key `<prefix>ai:<ipHash>:<window>`) AND the per-account and global daily caps shared with V2 (`checkV2Quota`, default 40 per account and 1,500 global per Ljubljana day; V1 and V2 turns count against the same counters).
- **Fail closed.** No store in production: live AI off, whatever the flag says. A store error: `limiter_error`, no paid call. A refused quota still returns the deterministic answer with a notice.
- **The flag** now matters only outside production with no store. Removing it from production (A5-12, U-02) is a hygiene step, not a cost control.
- **What it never touched:** the burst limiter (30 a minute per account) and the V2 daily quota.
