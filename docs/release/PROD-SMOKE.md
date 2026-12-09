# PROD-SMOKE - post-deploy production smoke (one disposable account)

Run by the release operator after a deploy has gone live. It exercises one throwaway reviewer end to end:
create -> activation + password login -> Home / catalog / product images -> Moj katalog -> at most 1 chat turn -> delete.
Derived from `S6-RELEASE-RUNBOOK.md` section 4, `ROLLBACK.md`, `docs/ACCESS.md`, `scripts/auth/provision.ts`
and `scripts/qa/prod-smoke.mjs`. Do this from a checkout that has `.env.upstash.local` (store access) and Playwright.

## Guarantees

- **Cost cap: the one disposable account sends at most ONE chat turn that reaches the model per run.** It is sent in the
  desktop pass only. The mobile pass checks the engine probe (GET, no model call) and that the chat input renders, but does
  not send. `scripts/qa/prod-smoke.mjs` enforces this with `MAX_CHAT_TURNS = 1`. `--no-chat` sends none. Do not rerun the
  script in a loop: one run per deploy, and repeat only by hand after a failure has been understood.
- Only a username starting with `s5disp-` is ever used. Real reviewer accounts and their activation links are never read, reset,
  rotated, revoked or deleted by this procedure, and no real activation link is opened.
- What enforces the prefix (be precise):
  - `auth:provision create` does NOT enforce it. Any `--reviewer` name is accepted, so the prefix is the operator's job: always build
    the name as `s5disp-...` (the `U=` line below).
  - `auth:provision delete-disposable` enforces it (`scripts/auth/lib.ts` `deleteDisposable`): the name and the stored username must start
    with `s5disp-`, the account must already be `revoked`, and `user:<name>` must map to that account id. Otherwise it refuses.
  - `scripts/qa/prod-smoke.mjs` enforces it in `readCredentials`: it refuses any credentials file whose username is not `s5disp-*`, and
    refuses an activation link whose origin differs from `--base-url`.
- Delete removes: the account record, the username mapping, the activation hash, the browser binding (device slots), stats, visits,
  active marker, and the entry in the accounts set. Sessions are not indexed by account and are not deleted directly: they become
  invalid at once because the account record is gone, and expire on their own after 24 h.
- Nothing prints the password, the activation link or cookies. Credentials live only in a file under `.secrets/` (git-ignored, never
  committed); delete it when done.

## Environment variable names (values are never written in docs, logs or commits)

| Name | Needed by | Note |
|---|---|---|
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | `auth:provision` | or the pair `KV_REST_API_URL`, `KV_REST_API_TOKEN` |
| `SPARKO_AUTH_SECRET` | the deployment (Vercel) | at least 32 characters; not needed on the operator machine |
| `SPARKO_PUBLIC_URL` | the deployment | optional |
| `SPARKO_STORE_PREFIX` | `auth:provision` | default `sparko:v2:`; or `--prefix` |

On the operator machine the store pair is supplied through `--env-file .env.upstash.local` (local file, never committed). The prefix
must match the production deployment, or the account is created in the wrong namespace.

## Commands, in order

```bash
mkdir -p handover/s8/logs .secrets
TS=$(date +%Y%m%d-%H%M); U=s5disp-s8-$TS; BASE=https://sparko-digital-catalog-assistant.vercel.app
# 0. baseline of real accounts
npm run auth:provision -- status --env-file .env.upstash.local > handover/s8/logs/accounts-before.txt
# 1. create (prints nothing secret; writes password + activation link to the file)
npm run auth:provision -- create --reviewer $U --base-url $BASE --env-file .env.upstash.local --out .secrets/s8-smoke-$TS.txt
# 2. smoke: anon checks, activation, password login, desktop + mobile passes, reload, second browser rejected
node scripts/qa/prod-smoke.mjs --credentials .secrets/s8-smoke-$TS.txt --base-url $BASE --expect-engine v2 \
     --log handover/s8/logs/prod-smoke-$TS.log ; SMOKE_RC=$?
# 3. cleanup - ALWAYS run, even if step 2 failed
npm run auth:provision -- revoke --user $U --env-file .env.upstash.local
npm run auth:provision -- delete-disposable --user $U --env-file .env.upstash.local
rm .secrets/s8-smoke-$TS.txt
npm run auth:provision -- status --env-file .env.upstash.local > handover/s8/logs/accounts-after.txt
diff handover/s8/logs/accounts-before.txt handover/s8/logs/accounts-after.txt   # only visits / last-visit may differ
echo "smoke exit: $SMOKE_RC"; grep -c s5disp- handover/s8/logs/accounts-after.txt   # expect 0
```

Never run `auth:provision -- reset`, `rotate-password` or `onboard` against a real reviewer as part of the smoke. `onboard` is for
real reviewers (see `docs/release/REVIEWER-ONBOARDING.md`) and is not part of this procedure. `--no-chat` skips the chat turn;
`--headed` shows the browser.

## What the smoke checks

1. Anonymous: `/`, `/domov`, `/letak`, `/moj-katalog` redirect to `/prijava`; `/api/chat*` return 401; `/prijava` is 200.
2. Activation in an isolated browser context (token leaves the URL), then password login; session and device cookies set.
3. Desktop 1440x900 then mobile 390x844 (touch), each over:
   - Home: carousel shows only the four retained catalogs (`spar-4926`, `specialitete-2026`, `despar-koper-1926`, `spar-4826`), product
     cards present, not empty, retention notice at most once;
   - catalog viewer: page image loads, switcher lists no old catalog;
   - product images (new): on Home, catalog and Moj katalog the script counts `<img>` that finished loading with `naturalWidth 0`
     (FAIL) and placeholder fallbacks `span[data-quality][role=img]` (reported as INFO with the count, not failed);
   - chat: engine probe `v2`; desktop only: one question posts to `/api/chat/v2` (200), non-empty reply (mobile: input visible, no send);
   - Moj katalog: add a product, listed, survives reload;
   - no pre-S6 catalog title or id visible anywhere.
4. Session survives reload; a second fresh browser is rejected with the correct password.

## Pass / fail

- PASS: smoke exit 0, `accounts-after` equals `accounts-before` for real accounts, no `s5disp-` in `status`, credentials file removed.
- FAIL on any check: keep the log, still run step 3, then decide with `docs/release/ROLLBACK.md` ("Rollback triggers").
- If delete-disposable refuses (not revoked, name mismatch) fix the cause; do not delete keys by hand and never SCAN-delete under `sparko:v2:`.
- Placeholders are expected for products without an approved image; investigate only a large jump compared with the previous release log.
