# ROLLBACK — SPARko production

Production deploys from `main` (Vercel project `sparko-digital-catalog-assistant`). Choose the **smallest** step that fixes the problem. Background: `docs/v2/RELEASE-RUNBOOK.md` §5.

| | Deployment | Commit |
|---|---|---|
| Current production (S6, 2026-12-07) | `sparko-digital-catalog-assistant-hv723tflm-matej-gaberc.vercel.app` (and the docs/QA-script-only commit after it) | 2c7e918 |
| Earlier S6 build (picker defect, superseded) | `sparko-digital-catalog-assistant-9za3hryjl-matej-gaberc.vercel.app` | e4602a1 |
| Failed build (never live) | `sparko-digital-catalog-assistant-j50ni1emg-matej-gaberc.vercel.app` | dd1b825 (TS2307 in `evals/browser`, fixed by `.vercelignore`) |
| Pre-S6 (full rollback target) | `sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app` | caa291f |

S6 note: because several S6 deployments followed caa291f, mdavje3mu is no longer the *immediately* previous production
deployment, so Hobby `vercel rollback` may refuse it. Order of preference: (1) Chat V2 problem only → set
`CHAT_V2_MODE=internal` in Vercel and redeploy (V1 answers ordinary reviewers, nothing else changes); (2) full rollback →
`npx vercel promote sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app` (then set `CHAT_V2_MODE=internal`),
or, if promote is refused, `git revert` the S6 range on main and push. Accounts in Upstash are untouched by any of these.

When a new release is promoted, update this table: the outgoing production becomes the rollback target.

**S6 (client-testing release, see `S6-RELEASE-RUNBOOK.md`)**: once the S6 RC is live, the table becomes
current = `<S6 deployment>` / `<RC sha>`, rollback target = `…-mdavje3mu-…` / caa291f (`npx vercel rollback sparko-digital-catalog-assistant-mdavje3mu-matej-gaberc.vercel.app`).
S6 runs with `CHAT_V2_MODE=all`; after a full rollback set it back to `internal` (what caa291f ran with). Hobby: only the
immediately previous production deployment can be rolled back to, and a rollback turns off domain auto-assignment —
the next push stays unpromoted until `npx vercel promote <url>`. caa291f has no catalog retention policy and shows the
expired V3.1 catalogs; items saved from the four S6 catalogs do not resolve there until roll-forward. To disable only the
retention policy, do NOT roll back: follow runbook §6 (flag in `src/config/catalogRetention.ts`, Lead 3) — and only once
valid catalogs are ingested, otherwise Home is empty.

## Step 1 — Chat V2 off (app is fine, V2 misbehaves)

1. Vercel → Project → Settings → Environment Variables → Production: set `CHAT_V2_MODE=off`.
   An unknown value also means `off` (fails closed), but set `off` explicitly.
2. Redeploy the **current** production deployment (Deployments → current → Redeploy). Env changes only apply to new deployments.
3. Verify (any signed-in browser):
   - `GET /api/chat/v2` returns **404**; the chat posts to `/api/chat` (V1).
   - Open V2 conversations continue on V1 at the next page load. No data migration; `sparko:chat2:*` keys expire on their own (state 24 h, quotas 48 h).

Per-user V2 can be narrowed without turning it off: `CHAT_V2_MODE=internal` (admins + `CHAT_V2_INTERNAL`) or `allowlist` (+ `CHAT_V2_ALLOWLIST`). Each change needs a redeploy.

## Step 2 — Full rollback (the release itself is broken: build, UI, auth, WP0)

Run from the main checkout (the one with `.vercel`). Pick the newest known-good deployment:

```bash
# S8 Milestone 1 (commit 76a3d43, live 2026-12-09 18:29 CET): the anchor for anything released after it
npx --yes vercel promote https://sparko-digital-catalog-assistant-rzvedpy5f-matej-gaberc.vercel.app
# S6 (commit 41f5bd0): only if Milestone 1 itself is the problem
npx --yes vercel promote https://sparko-digital-catalog-assistant-8rh7phild-matej-gaberc.vercel.app
```

or Vercel dashboard → Deployments → that deployment → "Promote to Production". Then:

- Also set `CHAT_V2_MODE=off`, so a later redeploy of the new code does not silently re-enable V2.
- `main` still points at the broken commit: the next push redeploys it. Revert on `main` (or keep pushes off `main`) until fixed.
- Browser data (F-4): the pre-WP0 build shares one `localStorage` key per browser. With the one-browser-per-reviewer rule this is contained, but do not share a browser between accounts until WP0 is back. Prefer step 1 for V2-only problems — it keeps WP0.

## Step 3 — Afterwards

- Smoke test on production (phone + desktop): `/prijava` login, Domov, `/letak`, Moj katalog, one chat question.
- Record time, reason, deployment id and the `CHAT_V2_MODE` value in the release notes.

## Never

- Never delete, FLUSH or SCAN-delete keys under `sparko:v2:` — that namespace holds the production reviewer accounts and sessions. A rollback does not touch Upstash.
- Never set `NEXT_PUBLIC_SPARKO_DEMO_DATE` in production as a "fix"; it must stay unset.
- Never reset, rotate or revoke reviewer accounts as part of a rollback; accounts are independent of the deployment.

## Rollback triggers (S8)

Production since 2026-12-09 18:29 CET is `76a3d43` (S8 Milestone 1); before that it was `41f5bd0` (S6 line, an ancestor of every S7/S8 candidate). Later S8 milestones roll back to Milestone 1 first. Decide in this order; the smaller step wins.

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
