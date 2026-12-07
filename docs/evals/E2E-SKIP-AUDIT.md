# E2E skip audit (S6 release-candidate baseline)

Lead 5 (Independent Quality and Evaluation), S7. Derived from code first, then cross-checked against R4. Read-only audit: no test was run.

## 1. Baseline evidence

- Run: `handover/s6/logs/phase-b/e2e-release.log` (`npm run test:e2e:release`, runner `scripts/e2e/run.mjs`). The log holds three sequential runs of 64 tests (setup + 3 projects):
  - `CHAT_V2_MODE=internal`: 12 skipped / 52 passed (l.76-77).
  - `CHAT_V2_MODE=off`: 48 skipped / 16 passed (l.150-151).
  - `CHAT_V2_MODE=all`: **15 skipped / 49 passed** (l.224-225), exit 0 (l.226). This is the run in scope.
- Earlier run of the same suite: `handover/s6/logs/e2e-release-pickerfix.log` (internal: 12 / 52; off run follows).
- Summarised in `handover/s6/qa/PHASE-B.md` and R4 (l.28).
- Config facts (`playwright.config.ts`): release suite = `release-*.spec.ts` only. `mobile-390` is Pixel 7 (Chromium); `tablet-768` and `desktop-1440` are `browserName: "chromium"`. The legacy suite's `webkit-iphone` project does not exist in the release suite. `retries: 0`, `trace: "off"`, `workers: 1`.

## 2. Independent count from source (CHAT_V2_MODE=all)

Only two release spec files contain skips. Searching `tests/e2e/**` for `skip(` / `fixme` / `skip:` gives 5 call sites, all in `release-archive.spec.ts` and `release-v2.spec.ts`. Legacy specs contain no skips.

Mode flags (`release-v2.spec.ts:18-21`): `ADMIN_V2 = MODE in {internal, allowlist, all}`, `REVIEWER_V2 = MODE === "all"`.

Active call sites under mode `all`:
- `release-archive.spec.ts:12` file-level, applies to 4 tests: skips on every project (4 x 3 = 12).
- `release-v2.spec.ts:151` skips 1 test on every project (1 x 3 = 3).
- `release-v2.spec.ts:190` and `:325` do not fire in `all` (`ADMIN_V2` true). `:398` does not fire (Chromium only).

12 + 3 = **15**. Matches the log. The log lists each skipped test per project (`-` lines in the all-mode block, e.g. l.8-11, 29-32, 50-53 for the archive tests).

## 3. The 15 skips (mode `all`)

All rows: projects = mobile-390, tablet-768, desktop-1440 (3 each).

| # | file:line | Test title | Skip condition (quoted) | Why skipped | Verdict | Recommendation |
|---|---|---|---|---|---|---|
| 1-3 | `release-archive.spec.ts:35` (skip at :12) | home: honest 'no active offers' notice, no demo-date label, empty discount panel | `test.skip(!LAST_VALID_TO \|\| TODAY <= LAST_VALID_TO, ...)`; `TODAY = new Date().toISOString().slice(0, 10)` (l.10, UTC) | Real clock 2026-12-07 <= latest `validTo` (2026-12-31, `specialitete-2026`), so a catalog is still current. Whole file is skipped, in every mode. | **gap** | Archive-mode Home is never exercised at a clock where all catalogs are expired. Inject the clock (see section 6) and assert the retention-aware Home (`home-no-offers` vs `retention-notice`, `HomeView.tsx:142-149`). |
| 4-6 | `release-archive.spec.ts:47` | letak: the catalog still opens and shows its (past) validity dates | same file-level skip (l.12) | same | **gap** | Same. Asserts `catalog-validity` and `catalog-expired` = "Pretekli katalog" (`LeafletView.tsx:415,419`). Needs a clock past `validTo`. |
| 7-9 | `release-archive.spec.ts:60` | moj katalog: every saved item says its offer ended, none is priced as current | same file-level skip (l.12) | same | **gap** | Same. Saved offers must show EXPIRED copy and no `data-price-pill="now"`. Not covered elsewhere at an expired clock. |
| 10-12 | `release-archive.spec.ts:71` | chat: asking for current offers says none are active | same file-level skip (l.12) | same | **gap** | Same. Note the V1 assertion text "Trenutno v SPAR katalogih ni aktivnih ponudb" runs only when `E2E_CHAT_V2_MODE !== "all"` (l.88-93); under `all` it only checks a non-empty reply and no price pill, so the archive-chat claim is weaker there. Run the archive suite in `internal` as well, and add a V2 archive assertion. |
| 13-15 | `release-v2.spec.ts:150` (skip at :151) | nothing the client sends can grant V2 | `test.skip(REVIEWER_V2, "every account is eligible in this mode")` | Under `all` the reviewer is already V2-eligible, so "spoofing cannot grant V2" has no meaning. | **by-design** | Keep. It does run in `internal` (log: ok at l.18, 39, 60) and `off`. The `all` baseline must therefore never be the only mode run in CI. |

Totals for the 15: **3 by-design, 12 gap** (4 distinct tests x 3 projects are gaps, 1 distinct test x 3 is by-design).

## 4. Skips that fire only in other modes or browsers

Not part of the 15.

| file:line | Scope | Condition (quoted) | Fires when | Verdict |
|---|---|---|---|---|
| `release-v2.spec.ts:190` (describe-level) | 5 test titles (`:192`, `:203`, `:230`, `:250` x3 variants, `:263`) = 7 tests x 3 projects = 21 | `test.skip(!ADMIN_V2, \`admins are not eligible with CHAT_V2_MODE=${MODE}\`)` | `CHAT_V2_MODE=off` only (`allowlist` and `all` keep `ADMIN_V2` true) | by-design. These are V2 behaviour tests; in `off` there is no V2. |
| `release-v2.spec.ts:325` (describe-level) | 5 tests (`:327`, `:342`, `:358`, `:378`, `:397`) x 3 = 15 | same `!ADMIN_V2` condition | `off` only | by-design |
| `release-v2.spec.ts:398` | throttled-network test (CDP) | `test.skip(browserName !== "chromium", "network emulation via CDP is Chromium-only")` | Never in the current config: all 3 release projects are Chromium (Pixel 7 device profile = Chromium). Log shows `:397` ok on all 3 projects. | by-design; dead branch today. Would silently skip if a WebKit/Firefox release project were added. |
| `release-archive.spec.ts:12` | 12 tests | UTC date check | All modes (see section 5) | gap, listed above |

Cross-check with the log: `off` skipped 48 = 12 (archive) + 15 (`:325` describe) + 21 (`:190` describe) = 48. Consistent. `internal` skipped 12 = archive only. Consistent.

## 5. Time bombs and clocks

1. **`release-archive.spec.ts:12` flips on a calendar date.** Latest `validTo` in `src/data/catalog.json` is 2026-12-31 (`specialitete-2026`; others: `spar-4926` 2026-12-08, `despar-koper-1926` 2026-12-15, `spar-4826` 2026-12-01). The skip releases when `TODAY > "2026-12-31"`, i.e. from **2027-01-01**. The four specs then start running without any code change.
2. **Clock used by the skip: UTC** (`new Date().toISOString()`, l.10). The app itself uses the real **Europe/Ljubljana** date (`src/lib/features.ts:51-55`, `src/lib/offerPhase.ts:6`). Consequences:
   - Ljubljana is ahead of UTC, so the spec never runs before the app considers the catalog expired (safe direction).
   - During 00:00-01:00 Ljubljana time on 2027-01-01 (CET, UTC+1) the app is already in archive mode but the spec is still skipped (an hour-long blind spot; harmless).
   - A time zone that is not UTC on the CI host does not matter, because `toISOString()` is always UTC.
3. **Likely red on first run after 2027-01-01.** With retention on (`src/lib/catalogRetention.ts`; `noOffers = useHasCurrentOffers() === false`, `HomeView.tsx:49`), retained expired catalogs may count as shoppable, so Home may show `retention-notice` instead of `home-no-offers`. Assertions in test 1 predate S6 retention. I did not execute this; it is inferred from code. Treat as "must be re-validated before 2027-01-01", not as a confirmed failure.
4. **Mismatch with the eval clocks.** The release build uses the real date; `NEXT_PUBLIC_SPARKO_DEMO_DATE` is a build-time pin (`features.ts:13`) and the spec's `TODAY` ignores it. For the eval clocks:
   - 2026-12-07: skipped (latest `validTo` 2026-12-31 not passed).
   - 2026-12-09: skipped (despar-koper-1926 and specialitete-2026 still valid).
   - 2027-01-05: would run on a real clock; on a pinned-date build (`build-demodate-20270105.log` exists in phase-b) the app is archived but the spec uses the machine's real date and stays skipped. The skip therefore cannot be used to test a pinned-future build.
5. No other calendar-dependent skip exists. `release-v2.spec.ts` skips depend only on `E2E_CHAT_V2_MODE` and `browserName`.

## 6. Recommendations (ordered)

1. Replace the real-clock skip with an injectable clock (for example `E2E_TODAY`, read by both the spec and a build pinned with the matching `NEXT_PUBLIC_SPARKO_DEMO_DATE`), and compare dates in Europe/Ljubljana. Run the archive suite as its own CI job on a build pinned to a date after 2026-12-31 (for example 2027-01-05, build already scripted in phase-b).
2. Update test 1 for retention semantics before 2027-01-01 so the unskip is not a surprise red.
3. Keep `internal` and `all` both in the release gate (test 13-15 only runs outside `all`).
4. Make the archive chat test assert the V2 archive notice under `all` instead of only "reply not empty".
5. Optional: fail (not skip) in `release-v2.spec.ts:398` if a non-Chromium project is ever added, or add a WebKit release project and a non-CDP throttle fallback.

## 7. Cross-check vs R4 (`handover/s7/review/R4-engineering.md` section (e), l.97-107)

Agreements:
- Same 15 = 12 + 3, same two files, same conditions, same latest `validTo` 2026-12-31, same 2027-01-01 flip, UTC clock noted.
- Same list of mode-only skips (`:190`, `:325` under `off`, `:398` non-Chromium never triggered).
- "By design in `all`; runs in `internal`" for the `:150` test.

Differences or additions:
- R4 says the archive specs would "fail in CI" on 2027-01-01. I could only establish it as likely (retention vs `home-no-offers`) from code, not by running; only test 1 is implicated by that reasoning, tests 2-4 are not shown to fail.
- R4 does not point out that the file-level skip fires in every mode (internal 12 skipped, off 48 includes these 12), so the archive coverage hole is mode-independent.
- R4 does not note the weakened archive-chat assertion under `all` (`release-archive.spec.ts:88-93`) or the pinned-demo-date vs real-`TODAY` mismatch (section 5.4).
- R4's `:190`/`:325` description as "under `off`" is correct; I add the count (21 + 15 tests) and the check that these sum to the logged 48.
- Verdict split: R4 does not label verdicts; mine is 12 gap / 3 by-design.
- Caveat on evidence: `src/data/catalog.json` in the `s7-evals` worktree lists 4 catalogs. The RC-time dataset may have contained more (retention shipped in S6); the 2026-12-31 maximum is the same in R4 and here.
