# S6 release runbook — client-testing release (prepared 2026-12-07, NOT executed)

Operator: Director (only the Director pushes `main` and changes Vercel env). All commands run from the **RC worktree**
(`C:/Users/Maj/sparko-wt/s5-int`, branch `sprint6/rc`) unless noted, with the gitignored `.env.upstash.local` and
`.vercel/project.json` copied in from the main checkout. Never paste passwords, activation links or cookies into chat,
logs or commits. Logs go to `handover/s6/logs/`.

Starting state (read-only check 2026-12-07): production alias → `sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app`, commit **caa291f**, READY; `CHAT_V2_MODE` = `internal` (Sensitive, value not readable
back; behaviour confirmed: `GET /api/chat/v2` unauthenticated → 401, so not `off`). Hobby plan.

## 0. Pre-flight (read-only)

```bash
git log --oneline -1                                   # the RC commit you will push; note it as <RC>
git diff caa291f <RC> --stat -- src/lib/auth src/proxy.ts src/app/aktivacija src/app/prijava src/app/api/auth src/app/skrbnik next.config.ts vercel.json
#   expected: empty (no auth/session/cookie change -> sessions, browser bindings and unused links survive the deploy).
#   If NOT empty: stop and review — a change to cookie names, key format or SPARKO_STORE_PREFIX logs everyone out.
grep -rn "sparko:v2:\|sparko_session\|sparko_device" src/lib/auth | head    # unchanged names
npm run auth:provision -- status --env-file .env.upstash.local > handover/s6/logs/accounts-before.txt   # non-secret table
npm run typecheck && npm test && npm run build                                                         # on the RC
```

Size gate (GitHub rejects files > 100 MB; warns > 50 MB). Run in the RC worktree:

```bash
git ls-files -z public | xargs -0 du -b | sort -rn | head -5        # largest tracked files; every one MUST be < 100 MB
git ls-files public | wc -l                                         # file count (Vercel CLI limit 15 000; git deploy fine)
```

`spar-4926/katalog.pdf` is ~89 MB uncompressed (DATA-CONTRACT): legal but over GitHub's 50 MB warning; pushes ~160 MB
of new binaries. Preferred: recompress PDFs to < 50 MB before the RC (Lead 1). Never `vercel deploy` from a local
checkout: `public/` is already ~200 MB and the Hobby CLI upload cap is 100 MB — deploy only via git push / `vercel redeploy`.
Make sure the new root PDFs are ignored by Vercel (`.vercelignore` needs `/261125-*.pdf` and `/261202-*.pdf`; request
filed with Lead 1/Director).

## 1. Turn Chat V2 on for every authenticated reviewer

`CHAT_V2_MODE=all` → every signed-in account (reviewer or admin) gets Chat V2 (UI + `/api/chat/v2`). Unauthenticated
requests stay blocked by `src/proxy.ts` (pages → `/prijava`, APIs → 401) before the V2 gate. Quotas unchanged:
40 V2 turns per user/day, 1 500 global/day (`CHAT_V2_DAILY_USER_LIMIT` / `CHAT_V2_DAILY_GLOBAL_LIMIT`).

```bash
npx vercel env update CHAT_V2_MODE --environment production --value all --yes
npx vercel env ls production | grep CHAT_V2_MODE        # shows "Encrypted/Sensitive", updated "just now"
```

**A redeploy IS required**: Vercel env changes apply only to deployments built after the change. Do this step
**before** the push in step 2, so the push build already carries `all` (one deploy). If done after the push, run
`npx vercel redeploy <new-deployment-url> -e production` (step 3 then verifies that deployment instead).

## 2. Push the RC

```bash
git push origin sprint6/rc:main          # Director only; must be a fast-forward of caa291f
```

## 3. Wait for READY and verify the live commit

```bash
npx vercel ls sparko-digital-catalog-assistant --prod | head -5     # newest production deployment → Ready
npx vercel inspect sparko-digital-catalog-assistant.vercel.app       # alias now points at the new deployment
git ls-remote origin refs/heads/main                                 # == <RC>
```

Commit check (deployment meta; token from the Vercel CLI login, never printed):

```bash
node -e "const t=require(process.env.APPDATA+'/com.vercel.cli/Data/auth.json').token,p=require('./.vercel/project.json');fetch('https://api.vercel.com/v13/deployments/sparko-digital-catalog-assistant.vercel.app?teamId='+p.orgId,{headers:{authorization:'Bearer '+t}}).then(r=>r.json()).then(d=>console.log(d.url,d.readyState,d.meta&&d.meta.githubCommitSha))"
```

Expect `<new url> READY <RC sha>`. Unauthenticated probes (no account needed):
`curl -sI https://sparko-digital-catalog-assistant.vercel.app/` → 307 to `/prijava`; `curl -s -o /dev/null -w "%{http_code}" https://sparko-digital-catalog-assistant.vercel.app/api/chat/v2` → 401.

## 4. Smoke test with a DISPOSABLE ordinary reviewer

Only `s5disp-` accounts may be deleted; real accounts are never touched. Uses 2 of the disposable account's V2 turns.

```bash
TS=$(date +%Y%m%d-%H%M); U=s5disp-s6-$TS; BASE=https://sparko-digital-catalog-assistant.vercel.app
npm run auth:provision -- create --reviewer $U --base-url $BASE --env-file .env.upstash.local --out .secrets/s6-smoke-$TS.txt
node scripts/qa/prod-smoke.mjs --credentials .secrets/s6-smoke-$TS.txt --base-url $BASE --expect-engine v2 \
     --log handover/s6/logs/prod-smoke-$TS.log
npm run auth:provision -- revoke --user $U --env-file .env.upstash.local
npm run auth:provision -- delete-disposable --user $U --env-file .env.upstash.local
rm .secrets/s6-smoke-$TS.txt
npm run auth:provision -- status --env-file .env.upstash.local > handover/s6/logs/accounts-after.txt
diff handover/s6/logs/accounts-before.txt handover/s6/logs/accounts-after.txt   # real accounts: only visits/last-visit may differ
```

Revoke + delete-disposable run even if the smoke fails. `prod-smoke.mjs` (isolated Chromium, headless; `--headed` to watch) checks:

- Unauthenticated: `/`, `/domov`, `/letak`, `/moj-katalog` → `/prijava`; `GET/POST /api/chat/v2`, `POST /api/chat` → 401; `/prijava` 200.
- Activation in a fresh context: token leaves the URL, password sign-in, session + device cookies.
- Desktop 1440×900 **and** mobile 390×844 (touch), same browser:
  - **Home is not empty**: carousel shows only `spar-4926`, `specialitete-2026`, `despar-koper-1926`, `spar-4826`;
    product cards > 0; no "0 izdelkov" / "Trenutno ni aktivnih ponudb"; retention notice at most once.
  - Catalog viewer: page image loads; catalog switcher lists no old catalog.
  - Chat: probe `{engine:"v2"}`; a question POSTs to `/api/chat/v2` (200), reply non-empty, cites no old catalog.
  - Moj katalog: "Dodaj v Moj katalog" on Home → item listed on `/moj-katalog`, survives reload.
  - **No old (V3.1 or older) catalog anywhere user-facing**: on every page, no visible title "katalog 40–44/26,
    14–16/26, prihranki 08/26" and no rendered attribute equal to an old id (`spar-4426`, `interspar-1526`,
    `spar-online-4426`, `despar-koper-1626`, `mega-spar-0826`, `spar-4326`, `spar-4126`, `interspar-1426`).
- Session survives reload; a second fresh browser is rejected with the correct password.

Manual add-on (2 min, real phone): open `/domov`, `/letak`, Moj katalog with the operator's own bound account, if any;
check the retention notice wording »Katalogi so na voljo za testiranje aplikacije. Veljavnost ponudb je navedena v
posameznem katalogu.« and that expired offers show their printed validity, never "aktualna".

Pass criteria: script exit 0, `accounts-after` equals `accounts-before` for real accounts, no `s5disp-` left in `status`.

## 5. Provision Testing01/02/03 (standard reviewers) — only after step 4 passes

`auth:onboard` never rotates and refuses an existing account (username lookup is case- and accent-insensitive). On
2026-12-07 none of Testing01/02/03 existed. `--layout flat` writes the established Sedem/NinaŠ files directly into
`C:/Users/Maj/.sparko-secrets/`: `sparko-<User>-credentials-<YYYYMMDD>.txt` + `sparko-<User>-email-<YYYYMMDD>.txt`
(complete Slovenian email, UTF-8 BOM, CRLF), and refuses to overwrite either file. Stdout shows only username and paths.

```bash
for U in Testing01 Testing02 Testing03; do
  npm run auth:onboard -- --reviewer $U --layout flat --out-dir "C:/Users/Maj/.sparko-secrets" \
      --base-url https://sparko-digital-catalog-assistant.vercel.app --env-file .env.upstash.local || break
done
npm run auth:provision -- status --env-file .env.upstash.local      # 3 new rows: reviewer, active, activated: no
```

Never add `--rotate` / use `provision create --rotate` for these. If one already exists, stop and ask; do not reset.
Send each person only their own email file; afterwards check `status` (activated: yes, browser bound).

## 6. Catalog retention policy (temporary, client testing) — how to turn it off later

Owner: Lead 3. Single source of truth `src/config/catalogRetention.ts` (`CATALOG_RETENTION`: `enabled: true`,
`reason: "spar-client-testing"`, `retainedCatalogIds` = the four ids, `notice`), runtime `src/lib/catalogRetention.ts`;
Home, grid, search, discounts, viewer, Moj katalog and Chat V2 all read it. While enabled, the four catalogs stay fully
usable after their printed expiry (printed validity shown unchanged, never called "current"); old catalogs are never
user-facing but still resolve by id (`src/data/historical.json`).

To turn it off (after the client-testing period):
1. **First** make sure `src/data/catalog.json` contains catalogs that are valid on the real date — otherwise the app
   becomes empty ("Trenutno ni aktivnih ponudb") the moment the flag is off.
2. Set `enabled: false` in `src/config/catalogRetention.ts` (Lead 3 draft also honours
   `NEXT_PUBLIC_SPARKO_CATALOG_RETENTION=off` **at build time** — confirm on the final RC before relying on it; a
   `NEXT_PUBLIC_*` change needs a rebuild: `npx vercel redeploy <current prod url> -e production`), commit, push.
3. Smoke as in step 4 with `prod-smoke.mjs`; expected: only offers valid today, no retention notice.

## 7. Rollback (smallest step first)

Current → after this release: rollback target = `sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app`
(caa291f). Update `docs/release/ROLLBACK.md` table after promotion.
**Done 2026-12-07:** live = 2c7e918 (`…-hv723tflm-…`); see ROLLBACK.md for why mdavje3mu may need `vercel promote`
rather than `vercel rollback` now.

| Problem | Action |
|---|---|
| V2 misbehaves, rest fine | `npx vercel env update CHAT_V2_MODE --environment production --value internal --yes` (or `off`), then `npx vercel redeploy <current prod url> -e production`. Verify a reviewer's `GET /api/chat/v2` → `{engine:"v1"}` (`internal`) or 404 (`off`). |
| Release broken (build/UI/data) | `npx vercel rollback sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app` → `npx vercel rollback status`. Then also set `CHAT_V2_MODE=internal` (caa291f ran with it) so a later redeploy doesn't carry `all`. |
| After an instant rollback | Hobby: rollback disables auto-assignment of the production domain; the next push will NOT go live until `npx vercel promote <good deployment url>`. Hobby can only roll back to the immediately previous production deployment. |
| Code fix needed on main | `git revert -m 1 <merge sha>` on `main`, push (auto-deploys), or push a fix. `main` still holds the bad commit after an instant rollback. |

Rollback side effects: caa291f shows the six V3.1 catalogs (expired, without retention) and does not know the four new
catalog ids, so items saved in Moj katalog from new catalogs will not resolve there until roll-forward (browser data is
kept). Accounts, sessions, browser bindings and activation links live in Upstash and are unaffected by any rollback.

## Never

- FLUSH, SCAN-delete or bulk-delete `sparko:v2:`; reset/rotate/revoke real accounts as part of a release or rollback.
- `delete-disposable` on anything but an `s5disp-` account (the CLI refuses anyway).
- `vercel deploy` from a local checkout; setting `NEXT_PUBLIC_SPARKO_DEMO_DATE` in production.
