# ROLLBACK — SPARko production

Production deploys from `main` (Vercel project `sparko-digital-catalog-assistant`). Choose the **smallest** step that fixes the problem. Background: `docs/v2/RELEASE-RUNBOOK.md` §5.

Release base: `1db50ea` (tag `s9-r1`). `scripts/release/release-check.mjs` (check l) fails when this file does not name
the release base it computes, so update this section with every release: the outgoing production becomes the rollback target.

| | Deployment | Commit |
|---|---|---|
| Production before the S9 desktop focus hotfix, **the rollback anchor** (S9 R1) | `sparko-digital-catalog-assistant-9jylzl800-matej-gaberc.vercel.app` | 1db50ea (tag `s9-r1`) |
| Before that (S9 hotfix) | `sparko-digital-catalog-assistant-hnvc7mgad-matej-gaberc.vercel.app` (`dpl_2n9m53Vn8y5zWeuFdJXyAy3SGiAH`) | f91ddcd (tag `s9-hotfix`) |
| Before that (S8 M2 desktop workspace) | `sparko-digital-catalog-assistant-kceoyhapq-matej-gaberc.vercel.app` (`dpl_ERMS5K12u1t3iybAvDEY1ebiGbHQ`) | e7d4b93 (tag `s8-m2`) |
| Before that (S8 M3, no desktop workspace) | `sparko-digital-catalog-assistant-4rliev99c-matej-gaberc.vercel.app` | 1ef96e3 (tag `s8-m3`) |
| Older anchors, only if every S8 build is broken | `…-rzvedpy5f-…` (S8 M1) / `…-8rh7phild-…` (S6) | 76a3d43 / 41f5bd0 |

Order of preference: (1) chat problem only → step 1 (env change + redeploy, nothing else changes); (2) the release itself
is broken → step 2, promote the previous production deployment `…-9jylzl800-…` (1db50ea). Hobby: a rollback turns off
domain auto-assignment, so the next push stays unpromoted until `npx vercel promote <url>`. Accounts in Upstash are
untouched by any of these.

## Step 1 — Chat V2 off (app is fine, V2 misbehaves)

1. Vercel → Project → Settings → Environment Variables → Production: set `CHAT_V2_MODE=off`.
   An unknown value also means `off` (fails closed), but set `off` explicitly.
2. Redeploy the **current** production deployment (Deployments → current → Redeploy). Env changes only apply to new deployments.
3. Verify (any signed-in browser):
   - `GET /api/chat/v2` returns **404**; the chat posts to `/api/chat` (V1).
   - Open V2 conversations continue on V1 at the next page load. No data migration; `sparko:chat2:*` keys expire on their own (state 24 h, quotas 48 h).

**Cost exposure (S9 A5-01).** Step 1 moves reviewers from V2 to the V1 route `/api/chat`. Until A5-01 is live in production,
V1 has only a per-IP limit and, with the production store configured under `KV_*` names and `ALLOW_UNLIMITED_AI` present,
no working limiter at all: step 1 therefore **raises** live-model cost exposure. Watch the Anthropic usage page while step 1
is in effect and keep it short. Once A5-01 is deployed, V1 shares the V2 daily caps (40 per account, 1500 global per
Ljubljana day) and fails closed in production without a store, so step 1 no longer raises the ceiling.

Per-user V2 can be narrowed without turning it off: `CHAT_V2_MODE=internal` (admins + `CHAT_V2_INTERNAL`) or `allowlist` (+ `CHAT_V2_ALLOWLIST`). Each change needs a redeploy.

## Step 2 — Full rollback (the release itself is broken: build, UI, auth, WP0)

Run from the main checkout (the one with `.vercel`; it holds the project link, no token is passed on the command line).
Promote the previous production deployment:

```bash
# Previous production: S9 R1, commit 1db50ea (tag s9-r1). The anchor for anything released after it.
npx --yes vercel promote https://sparko-digital-catalog-assistant-9jylzl800-matej-gaberc.vercel.app
# Only if R1 itself is the problem: S8 M2, commit e7d4b93 (tag s8-m2)
npx --yes vercel promote https://sparko-digital-catalog-assistant-kceoyhapq-matej-gaberc.vercel.app
# Only if M2 itself is the problem: S8 M3, commit 1ef96e3 (no desktop workspace)
npx --yes vercel promote https://sparko-digital-catalog-assistant-4rliev99c-matej-gaberc.vercel.app
```

or Vercel dashboard → Deployments → that deployment → "Promote to Production". Then:

- Also set `CHAT_V2_MODE=off`, so a later redeploy of the new code does not silently re-enable V2.
- `main` still points at the broken commit: the next push redeploys it. Revert on `main` (or keep pushes off `main`) until fixed.
- Browser data (F-4), only when promoting the S6 anchor `…-8rh7phild-…`: that pre-WP0 build shares one `localStorage` key per browser. With the one-browser-per-reviewer rule this is contained, but do not share a browser between accounts until WP0 is back. Prefer step 1 for V2-only problems — it keeps WP0.

## Step 3 — Afterwards

- Smoke test on production (phone + desktop): `/prijava` login, Domov, `/letak`, Moj katalog, one chat question.
- Record time, reason, deployment id and the `CHAT_V2_MODE` value in the release notes.

## Never

- Never delete, FLUSH or SCAN-delete keys under `sparko:v2:` — that namespace holds the production reviewer accounts and sessions. A rollback does not touch Upstash.
- Never set `NEXT_PUBLIC_SPARKO_DEMO_DATE` in production as a "fix"; it must stay unset.
- Never reset, rotate or revoke reviewer accounts as part of a rollback; accounts are independent of the deployment.

## Rollback triggers

Production since 2026-12-10 is `f91ddcd` (S9 hotfix); before that it was `e7d4b93` (S8 M2). Decide in this order; the smaller step wins.

| Observation after a deploy | Step |
|---|---|
| Build fails on Vercel (nothing went live) | None needed: production keeps the previous deployment. Fix and push; do not roll back. |
| Only chat misbehaves: wrong or empty answers, `/api/chat/v2` 5xx, quota errors for ordinary reviewers | Step 1: `CHAT_V2_MODE=internal` (or `off`), redeploy current production. |
| `PROD-SMOKE.md` fails on login or activation, anonymous pages are open (no redirect to `/prijava`), `/api/*` answers 200 without a session | Step 2 immediately (security), then investigate. |
| Home empty or showing an expired catalog, wrong retained set, old (pre-S6) catalog visible | Step 2 if it cannot be fixed with a push inside the hour; reviewers see it directly. |
| Product images: `naturalWidth 0` failures in the smoke on Home / catalog / Moj katalog, or a placeholder count far above the previous release log | Step 2 if images are broken for most products; a few placeholders alone are not a trigger. |
| Static leaflet/product images 401 or 404 for a signed-in reviewer | Step 2. |
| Error rate or latency clearly worse than before in Vercel logs for 15 minutes, with no fix ready | Step 2. |

Never a trigger by itself: a single failed chat turn, one missing product photo, visits counters differing in the accounts diff.

## Command reference

```bash
# state (read-only)
git rev-parse --short HEAD; git log --oneline -5
npx vercel ls sparko-digital-catalog-assistant           # find the previous production deployment URL
npx vercel inspect <deployment-url>                       # commit, env, build status
# Step 2: roll back to the previous production deployment (Hobby: only the immediately previous one)
npx vercel rollback <deployment-url>
npx vercel promote  <deployment-url>                      # when rollback is refused, or to roll forward again
# Step 1: V2 only (set in Vercel -> Environment Variables, then redeploy the current production)
#   CHAT_V2_MODE = off | internal | allowlist | all
# git side (if promote is refused): revert the release range on main and push (push = production deploy)
git revert -m 1 <merge-sha>            # a merge commit
git revert <oldest>^..<newest>         # a plain range
# after any rollback: smoke the restored build
#   follow docs/release/PROD-SMOKE.md (disposable s5disp- account only)
```

After a rollback a Hobby project stops auto-assigning the domain: the next push stays unpromoted until `npx vercel promote <url>`.
Record time, trigger, deployment ids and the `CHAT_V2_MODE` value in the release notes. Accounts in Upstash are never part of a rollback.
