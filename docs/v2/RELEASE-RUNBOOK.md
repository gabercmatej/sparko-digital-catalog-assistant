# RELEASE RUNBOOK — SPARko V4 (Chat V2 behind a server-side gate)

The architect performs the release. Leads do not push, deploy or change Vercel env.

**Rollback target:** the previous production deployment `sparko-digital-catalog-assistant-8gagx7hmw-matej-gaberc.vercel.app`, plus `CHAT_V2_MODE=off`.

## 0. Gate decision (NIGHT-PLAN §5)

| Holdout result | `CHAT_V2_MODE` to ship |
|---|---|
| ≥ 95 % and zero critical failures | `all`: V2 is the default for authenticated reviewers |
| < 95 % and zero critical failures | `internal`: V2 for admins and `CHAT_V2_INTERNAL` only; clients stay on V1 |
| any critical failure | V2 code does not ship. WP0 alone may ship if gates 1–3 pass. If V2 code is still in the build, keep `CHAT_V2_MODE=off`. |

## 1. Pre-flight (local, on the merge candidate)

Run from the release worktree. Every command must exit 0.

```sh
npm ci
npm run typecheck        # next typegen && tsc --noEmit
npm run lint
npx vitest run
E2E_PORT=3200 npm run test:e2e:release   # builds once, then release-*.spec.ts at three server clocks in internal, off and all
```

`npm run test:e2e:release` leaves the production build in `.next`; that is the build to compare against what gets deployed.
`npm run release:gate` runs typecheck, lint, unit tests, build, `release:check --strict` and this E2E suite in one go.

### E2E builds

One build serves every E2E run (S7). No date is inlined in the client bundle: the server clock comes from the server-only
`SPARKO_TEST_NOW`, which `scripts/e2e/run.mjs` sets from `E2E_TEST_NOW` when it starts `next start`, together with
`SPARKO_TEST_CLOCK=1` (a production build ignores `SPARKO_TEST_NOW` without that explicit opt-in, `src/lib/clock.ts`). The
client takes "today" from the server. Never set `SPARKO_TEST_NOW` or `SPARKO_TEST_CLOCK` in Vercel.

| Suite | Specs | Command |
|---|---|---|
| release | `tests/e2e/release-*.spec.ts`, incl. `release-auth.spec.ts` (anonymous redirect, activation, second browser rejected, revoked session, reviewer blocked from `/skrbnik`) | `npm run test:e2e:release` |
| legacy | archived in S9 (A5-04) to `tests/e2e-archive/legacy/`; the specs no longer load against the current fixtures | `npm run test:e2e:legacy` only prints where they went |

- The release run is a matrix: every clock in `E2E_CLOCKS` (default 2026-12-07, 2026-12-09, 2027-01-05) x every mode in `E2E_CHAT_V2_MODES` (default `internal`, `off`, `all`; S9 A5-06) x every pipeline in `E2E_PIPELINES` (default `legacy`). Each entry starts its own `next start` and a fresh fake Upstash with a random token; the API key and `SPARKO_PAID_API` are blanked.
- Extra arguments go to Playwright, e.g. `npm run test:e2e:release -- --project=setup --project=mobile-390`. `E2E_SKIP_BUILD=1` reuses the existing build. `E2E_CHAT_V2_MODE=internal|off|all` limits the run to one mode.
- Projects: Chromium `mobile-390`, `tablet-768`, `desktop-1440` and WebKit `webkit-iphone` (390x664, the iOS engine; S9 A5-06). `release-auth.spec.ts` runs once per engine, on `mobile-390` and `webkit-iphone` (it opens its own fresh browser contexts). Firefox is not installed (A5-07).
- Skips are not passes: each entry prints `passed/failed/flaky/skipped`, the summary prints the skip total, and a full run (no Playwright arguments) fails when an entry skips more than `scripts/e2e/skip-baseline.json` allows for its mode. Raise the baseline only in a reviewed commit that says which test now skips and why. A mode with no recorded baseline fails too. Measured at SPARKO_TEST_NOW=2026-12-07 (S9 A5-06): `internal` 10, `off` 57. `all` is a provisional 10 (not measured; set equal to `internal`). A low guess can only fail loudly, never hide a skip. Confirm or correct all three, as the most skips across the three clocks, from the first full matrix on the integration branch.

**Also check:**
- A clean-checkout build: `git worktree add --detach <tmp> HEAD`, then `npm ci` and `npm run build` with no `.env`. Remove the worktree afterwards.
- `git grep -n "sparko:v2:" -- src` shows only auth code, plus the client `localStorage` key `sparko:v2:u:` / `sparko:v2:session-scope`. Chat V2 server code must use `sparko:chat2:` only.
- After E2E, ports 3200 and 3199 are free.

## 2. Vercel environment (Production)

Set these before deploying. Changing an env var takes effect on the next deployment, not on running ones.

| Variable | Value | Notes |
|---|---|---|
| `CHAT_V2_MODE` | `off` → `internal` → (`all`) | Required. Unset means `off`. Start with `internal`. |
| `CHAT_V2_INTERNAL` | comma-separated usernames | Internal testers who are not admins. Admins are always internal. |
| `CHAT_V2_ALLOWLIST` | comma-separated usernames | Only used in `allowlist` mode. |
| `CHAT_V2_DAILY_USER_LIMIT` | `40` (default) | Live model turns per user per Ljubljana day. Over the limit, answers are deterministic. |
| `CHAT_V2_DAILY_GLOBAL_LIMIT` | `1500` (default) | Global daily cap on live turns. |
| `CHAT_V2_MODEL` / `CHAT_V2_EFFORT` | per the Chat lead's benchmark | Default model is in `v2/config.ts`. |
| `ANTHROPIC_API_KEY` | already set | Without it, V2 answers in deterministic offline mode. |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | already set | The V2 session store and quotas use the `sparko:chat2:` prefix in the same database. They never touch `sparko:v2:`. |
| `CHAT_V2_ENABLED` | leave unset | Ignored in production. |
| `NEXT_PUBLIC_SPARKO_DEMO_DATE` | **unset** | Production uses the real date, so archive mode shows when catalogs have expired. |

**Do not set `CHAT_V2_STORE_PREFIX`.** A value starting with `sparko:v2:` is rejected and replaced with `sparko:chat2:` anyway.

## 3. Deploy

1. Deploy the merge candidate as a **preview** first. Run the smoke test (section 4) against the preview URL with a disposable account created by an admin. Never use real reviewer activation links.
2. Promote to production with `CHAT_V2_MODE=internal`. Repeat the smoke test on production with an admin account.
3. Move to `CHAT_V2_MODE=all` only if gate 4 allows it, then redeploy and smoke-test again.

## 4. Smoke test (about 10 minutes, phone and desktop)

| # | Step | Expected |
|---|---|---|
| 1 | Open the site signed out | Redirect to `/prijava`. `GET /api/chat/v2` does not return an `engine`. |
| 2 | Sign in (disposable reviewer) | Lands on `/domov`. Home shows "Trenutno ni aktivnih ponudb." while all catalogs are expired, and no demo-date label. |
| 3 | DevTools: `GET /api/chat/v2` | `internal` mode: reviewer gets `{"engine":"v1"}`, admin or internal user gets `{"engine":"v2"}`. `off` mode: 404. |
| 4 | Ask in chat: "Kaj je ta teden v akciji?" | Reviewer on V1: "Trenutno v SPAR katalogih ni aktivnih ponudb …". The Network tab shows `POST /api/chat` only. |
| 5 | Same question as an admin (V2) | `POST /api/chat/v2` streams. Any product cards carry the caption "Arhiv: ponudba iz kataloga, ki je veljal …". Nothing is priced as current. |
| 6 | Letak | The catalog opens and shows its past validity dates, with the label "Pretekli katalog" while it has expired. |
| 7 | Moj katalog (save one product first) | Every row says "Ponudba je potekla …" or "Pretekla ponudba …". No green "now" price pill. |
| 8 | Sign out, sign in as another account in the same browser | No conversations from the first account are visible. |
| 9 | Vercel logs | No `[chat-v2] server_error` bursts and no secrets in log lines. |
| 10 | Upstash data browser | New keys appear only under `sparko:chat2:state:` and `sparko:chat2:quota:`. |

## 5. Rollback

Choose the smallest step that fixes the problem.

1. **V2 misbehaves but the app is fine:** set `CHAT_V2_MODE=off` in Vercel Production and redeploy the current deployment.
   - The probe returns 404 and every client uses V1 (`/api/chat`) from its next page load.
   - Open V2 conversations continue on V1.
   - No data migration is needed. The `sparko:chat2:*` keys expire on their own: state after 24 h, quota counters after 48 h.
2. **The release itself is broken (WP0, build or UI):** roll production back to the previous deployment.
   - `npx vercel rollback sparko-digital-catalog-assistant-8gagx7hmw-matej-gaberc.vercel.app`, or use the Vercel dashboard: Deployments → that deployment → "Promote to Production".
   - Also set `CHAT_V2_MODE=off`, so a later redeploy of the new code does not re-enable V2 unexpectedly.
3. **Afterwards:** confirm smoke steps 1–4 on the rolled-back production, and record the time, reason and deployment id in the release notes.

**Never** delete or flush keys under `sparko:v2:` during a rollback. That namespace holds the production reviewer accounts and sessions.

### Browser data (WP0 per-account storage, F-4)

- **After the deploy:** each account keeps its saved products and conversations in its own `localStorage` key (`sparko:v2:u:<scope>`). Existing reviewers therefore start with an **empty** Moj katalog and conversation list on their first visit. Nothing is lost: the old shared key `sparko:v2` stays in the browser **untouched**, and a byte-for-byte copy is written to `sparko:v2:legacy`. The new build never reads either key into any account's state.
- **On a rollback** to the pre-WP0 deployment, the old build finds `sparko:v2` exactly as it left it, so reviewers see their old saved items and conversations again. Anything saved while on the new build stays in the per-account keys and comes back if the new build is redeployed.
- **Privacy on rollback (F-4).** The new build never writes into `sparko:v2`, so nothing saved under WP0 can reach another account through the shared key after a rollback. But the pre-WP0 build itself shares one key per browser: if two accounts use the same browser on that build, each sees the other's saved items and conversations. That was the pre-WP0 behaviour, and a rollback brings it back. It is mitigated by the one-browser-per-reviewer rule, but it is not fixed. So: for a V2 problem, use step 1 (`CHAT_V2_MODE=off`), which keeps WP0. Roll back past WP0 only if WP0 itself is broken. Then record it in the release notes, and do not share a browser between accounts until WP0 is back.
- **Removing the legacy keys** (`sparko:v2`, `sparko:v2:legacy`) is deferred to a later release, once rollback to the pre-WP0 build is no longer needed.

## 6. Known limitations

- **F-5, client-supplied assistant history (closed on the prompt side).** `POST /api/chat/v2` still takes the conversation history from the client and forwards it within the caps (at most 24 entries of 4000 characters). The engine no longer replays it with the assistant role. `buildMessages` puts the last 12 turns (at most 1500 characters each, neutralized) into the single user message as a quote: user turns as "uporabnik je napisal", earlier answers inside `<citat_odgovora>` marked unverified. The model therefore never sees a forged answer as something it said. The system prompt says history is never a source of facts, and every new answer still goes through the server validator, so a price, percent or date found only in the history is blocked. Tests: `tests/unit/v2-prompt-history.test.ts` (no assistant role, a forged quote cannot close the quote or open a context block, caps, cache breakpoint), `tests/unit/v2-history-forgery.test.ts` and `tests/unit/v2-route.test.ts`. What remains: a forged quote can still steer the topic of the reply. Server-side history or signed turns would close that, and are not in this release.
- **F-8, date.** Chat V2 always uses the real date and ignores `NEXT_PUBLIC_SPARKO_DEMO_DATE`; the rest of the app reads that variable. It must stay **unset** in production (see section 2), otherwise the UI and V2 would disagree about which catalog is current.
- **F-12, evals holdout.** `evals/cases/holdout.json` in this branch is the legacy 24-case holdout and stays as it is. It is not the gate-4 holdout and must not be opened or edited by the release.
