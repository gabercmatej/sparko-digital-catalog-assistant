# Mobile/tablet screenshot harness

One shared harness proves that mobile and tablet did not change between a baseline build and a candidate build.
Script: `scripts/qa/screens.mjs` (helpers in `screens-lib.mjs`, unit test `tests/unit/screens-lib.test.ts`).

## Capture

    npm run qa:screens -- capture --out <dir> [--url <base>] [--storage-state <file>] [--label <l>] [--note <n>]

- Viewports 390x844, 360x740, 820x1180, 1180x820 (touch, DPR 1, sl-SI, Europe/Ljubljana, reduced motion).
- Screens: home, letak, chat (mock product cards), moj-katalog-empty, moj-katalog-items, product-sheet.
- Output: `<dir>/<WxH>/<screen>.png` plus `<dir>/meta.json` (git sha, viewports, clocks, timings, self-diff).
- Without `--url` it starts fake Upstash (3251) and `next start` (3250) from the existing `.next`
  (needs a finished build; it never builds), logs in a test user, captures, and stops everything.
- Each screen is captured twice (second pass in `<dir>/_selfcheck/`); the self-diff is printed and stored in meta.json.
- Other flags: `--viewports 390x844,...`, `--screens home,chat`, `--clock <iso>`, `--dpr n`, `--no-selfcheck`.

## Lead 1: produce a baseline (build of the baseline commit)

    npm run qa:screens -- capture --out handover/s8/desktop/baseline-d6e4fca --label d6e4fca

## Coordinator: compare baseline vs candidate

    npm run qa:screens -- capture --out <candidateDir> --label <candidate-sha>
    npm run qa:screens -- compare <baselineDir> <candidateDir> --out <diffDir> [--threshold 0.001]

- Files are matched by key `<WxH>/<screen>`; the flat layout (`mobile-phone-390x844-domov.png`) is also read,
  with aliases domov=home, moj-katalog-saved=moj-katalog-items.
- Pixel diff with per-channel tolerance 2. Writes `<diffDir>/report.json`, `report.md`, and red-highlight `*.diff.png`.
- Verdicts: PASS, CHANGED (ratio above threshold), MISSING, SIZE (dimension mismatch), EXTRA (informational).
- Exit code 1 on any CHANGED, MISSING or SIZE.

## Known limitations

- Self-diff is not strictly 0: up to about 150 px (below 0.02 %) of sub-pixel anti-aliasing noise on rounded
  rail-card corners in home and moj-katalog-empty. The default threshold 0.001 absorbs it; the capture only fails above it.
- The chat input is blurred before the screenshot (focus ring flickers between runs).
- Chat uses the offline deterministic pipeline (`CHAT_V2_MODE=internal`, empty `ANTHROPIC_API_KEY`), not real inference.
- Capture and baseline must use the same DPR and clock; compare only the same harness version.
