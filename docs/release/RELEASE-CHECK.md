# RELEASE-CHECK - pre-push gate for a release commit

`scripts/release/release-check.mjs` inspects a commit and prints one line per check plus a summary. It is read-only: it runs git
(`diff`, `ls-tree`, `grep`, `show`), reads files, runs `scripts/lint-eval-leak.mjs` and `scripts/perf/bundle-budget.mjs`. It never
builds, never uses the network, never opens `.env*`, `.secrets/` or holdout files, and redacts every secret value it reports.

```bash
npm run release:check                                   # HEAD against the last release tag, after a real build
npm run release:gate                                    # the whole gate (S9 A5-03), stops at the first failure
node scripts/release/release-check.mjs --commit <sha> --skip-build-checks    # source checks only, no .next needed
node scripts/release/release-check.mjs --base <prod-sha> --json --validate-data
```

Options: `--commit` (default HEAD), `--base` (default: the newest release tag `s<N>-<name>`, not `-rcN`, that is an ancestor of
the commit and does not point at it; `41f5bd0` only if no tag qualifies; check a prints the base and its source), `--json`,
`--skip-build-checks` (f and h reported as **SKIP**), `--strict` (exit 1 on any SKIP), `--validate-data` (also runs the dataset
validator). Exit 1 if any check is FAIL (or, with `--strict`, SKIP), else 0. Last line:
`RELEASE-CHECK <sha> PASS|INCOMPLETE|FAIL (<n> fail, <n> warn[, <n> skip])`. S9 A5-03: a skipped check is SKIP, never PASS, and
any SKIP makes the verdict INCOMPLETE (i is SKIP when the base is not an ancestor).

## Release gate (`npm run release:gate`)

`scripts/release/gate.mjs` runs `npm run typecheck`, `npm run lint`, `npx vitest run`, `npm run build`,
`release-check.mjs --strict`, then `scripts/e2e/run.mjs release` with `E2E_SKIP_BUILD=1` (E2E_PORT default 3250). It stops at the
first non-zero exit, prints PASS / FAIL / NOT RUN per step and `RELEASE-GATE PASS|FAIL`, and exits 1 on any failure. Every step
runs with `ANTHROPIC_API_KEY=""` and `SPARKO_PAID_API=""`. `node scripts/release/gate.mjs --list` prints the steps.

## Checks

| | Check | What it means |
|---|---|---|
| a | Commit identity | Commit resolves, base is its ancestor; prints commit and file counts. FAIL if base is not an ancestor. |
| b | Secrets in diff | Scans lines added since base for key patterns (provider keys, bearer/private keys, long high-entropy assignments, Upstash tokens). Known test fakes are ignored; hits in test files are WARN, in shipped code FAIL. Forbidden paths (`.env*`, `.secrets/`, key files) FAIL. |
| c | Eval / holdout | Counts eval files that Vercel would upload (`.vercelignore` applied), `src` imports of `evals/`, and runs the eval-leak lint. FAIL if `src` imports `evals/` or the lint fails; holdout directory / v7 marker mentions and uploaded eval content (cases, results, holdout-named files) are WARN. |
| d | Large / dev artifacts | Added files matching dev-artifact rules (logs, dumps, `*.out`, archives, local tool files) FAIL; any added file over 1 MB is WARN; expected data (public catalogs/products, datasets) is counted and WARN. |
| e | Deployed payload | Size and file count after `.vercelignore`; WARN while the v2-source payload (about 10 MB) is still deployed. |
| f | Compiled flags | Needs `.next`. Checks `BUILD_ID` exists, build age, build is of this commit, `sparko-build.json` kind=real and no demo date. Lists `NEXT_PUBLIC_SPARKO_*` names in source and whether they are set in this shell. Always at least WARN: values inlined at build time cannot be read back from the bundle and server flags live on Vercel. |
| g | Dataset integrity | Recomputes file sha256s against `datasets/<ver>/manifest.json`, the version (date + first 12 hex of the digest over sorted `name:sha` lines) and that `src/data` equals `datasets/<ver>`, for the pointer in `datasets/current.json`. It does not judge data content (use `--validate-data`). |
| h | Bundle budget | Runs the bundle-budget script against `.next` (per-route gzip limits, no `historical.json` and no `catalog.json` embedded in `.next/static`). |
| i | Cached assets modified in place | Files under `public/products/` or `public/catalog/` modified (same path) since base. WARN: they are cached `private, max-age=86400, swr=604800`, so a reviewer may see the old image for about a day; publish under a new path instead. |
| j | Test servers blank the paid API key | Every file under `scripts/`, `tests/` and `playwright*.ts` (read from the commit) that starts a Next server (`next start/dev`, `npm run dev/start`, `next/dist/bin/next start`) must force `ANTHROPIC_API_KEY: ""` and `SPARKO_PAID_API: ""` once per launch and never assign them a value; `scripts/e2e/run.mjs` must pass its blanked `base` env to the build and every Playwright run. FAIL otherwise, and also if `playwright.config.ts` no longer launches a server (the guard would be blind). An empty value survives `.env` loading (`@next/env` fills only undefined keys), so `""` is an effective block. Unit twin: `tests/unit/e2e-key-guard.test.ts` (part of `npm test`). |
| k | Uploaded TS never imports a .vercelignore'd file | `next build` type-checks every uploaded `.ts/.tsx/.mts` file; one importing a file excluded by `.vercelignore` fails only on Vercel. FAIL on any such import. |
| l | ROLLBACK.md names the release base | S9 A5-05. `docs/release/ROLLBACK.md` at the commit must contain the 7-char sha of the release base (the production being replaced, which is the rollback target). FAIL if it does not (the anchors table is stale); WARN if the base is a tag and the tag name is missing. Update the "Release base:" line and the anchors table with every release. Unit test: `tests/unit/release-check.test.ts`. |

## Manual gate steps the script does not run

- `SPARKO_PERF_STRICT=1 npx vitest run tests/unit/v2-search.test.ts`, alone on a quiet machine (Lead 3, A-19): enforces the
  original 20 ms/query bound. A failure is a performance regression, not flakiness.
- `npm run typecheck`, `npm run lint`, `npm run validate:data`, `npm test`, `ANTHROPIC_API_KEY= npm run build`, then
  `ANTHROPIC_API_KEY= E2E_PORT=3250 E2E_SKIP_BUILD=1 npm run test:e2e:release` (mock inference only).

## What the operator must do

- PASS: continue.
- WARN: not a blocker, but each WARN needs a one-line decision in the release notes. Typical: f = open Vercel Project -> Settings ->
  Environment Variables and the build log and confirm the expected flags (store finder OFF, personalization OFF, `CHAT_V2_MODE`,
  `NEXT_PUBLIC_SPARKO_DEMO_DATE` unset); b in tests = confirm it is a fixture; c/e = confirm the uploaded eval or large files are
  intended (better: extend `.vercelignore`).
- FAIL: do not push to `main`. Real secret: rotate it first (the commit is already in history if pushed), then remove it. Wrong or
  missing build: rebuild from the exact commit, rerun. Dataset mismatch: regenerate the manifest, never edit it by hand. A FAIL you
  believe is a false positive must be fixed in `scripts/release/lib.mjs` (with a unit test in `tests/unit/release-check.test.ts`), not skipped.
- Always follow a push with `docs/release/PROD-SMOKE.md`; rollback rules are in `docs/release/ROLLBACK.md`.
