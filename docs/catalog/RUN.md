# Running the extractor

All commands run from the repo root with `PYTHONIOENCODING=utf-8`.

## Extract a catalog (one command)

```
python -m scripts.catalog.extract <catalog.pdf> --out <runDir> [--catalog-id spar-4926]
       [--pages 1-8] [--resume] [--vision off|cache-only|on] [--budget-usd N] [--quiet]
```

- `--pages` is 1-based and inclusive, for example `3`, `1-8` or `1,4,9-12`. Since 1.3.0 a subset run is never `complete`: run.json has `complete=false`, `pagesRequested` (the spec) and `pagesTotal`, so a partial run cannot be ingested as a catalog. `complete=true` needs every page of the PDF.
- `--resume` reuses `pages/<n>.json` when it matches pdfSha256, pipelineVersion, catalogId, vision mode and the meta hash. Run `--pages 1-4` and then `--resume` with no `--pages`: only pages 5..N are extracted, and the output is byte-identical to a single full run.
- `--catalog-id` defaults to a slug of the file name.
- Exit codes: **0** done (review items are normal), **2** input error (missing or unreadable PDF, bad `--pages`, vision refused, corrupt `overrides.jsonl` in the run directory), **3** internal error (traceback on stderr).

## Outputs (`<runDir>/`)

| File | Contents |
|---|---|
| `records.jsonl` | one record per offer group, sorted (page, groupId) |
| `review/queue.jsonl` | the `needs_review` records, each with a plain-language `question` and `reviewReasons` (1.4.0) |
| `run.json` | the run report: counts by state and stateReason, pages, pagesResumed, timings, vision summary (calls / cacheHits / usd), recordsSha256, overridesApplied, `overrides` (1.4.0: applied / relocated / orphaned / invalid / unanchored / demoted reviewer decisions), catalog meta, `reconciliation` (price-like spans per page, accounted or not; `warningCount` pages with unaccounted spans, also logged as WARNING) |
| `pages/<n>.json` | per-page resume units |
| `crops/<sha>.png` | packshot and vision crops, content-addressed |
| `overrides.jsonl` | reviewer decisions, re-applied on every rerun |

## Review loop

```
python -m scripts.catalog.extract review <runDir> --export review.csv   # also writes review-rejected.csv
# reviewer fills decision / corrected values in the CSV
python -m scripts.catalog.extract review <runDir> --from-csv review.csv --by <name> [--out overrides.jsonl]
python -m scripts.catalog.extract review <runDir> --apply overrides.jsonl --by <name>
```

See REVIEW.md.

## Benchmark against gold

```
python scripts/catalog/extract/bench.py --gold src/data/catalog.json \
  --run spar-4926=<runDir> [--run ...] --split all \
  --classify docs/catalog/classifications.json --out report.json --disagreements d.jsonl
```

## Tests

```
python -m unittest tests.catalog.test_pipeline tests.catalog.test_bench tests.catalog.test_review tests.catalog.test_fixround tests.catalog.test_layout_round tests.catalog.test_review_round tests.catalog.test_r2_layouts tests.catalog.test_r2_review
```

This runs 90 tests in pipeline 1.4.0. (`npm run test:extract` still lists only the first six modules, 70 tests; adding the two R2 modules to package.json is requested in REQUESTS.md.)
- `test_s7_brand_pack` (7 tests, 1.5.0): brand anywhere in the name, soft brands from the name only, ambiguous brands, joined segments, size-range hints are not a pack. In `npm run test:extract`.
- `test_r2_layouts` (7 tests, 1.4.0) seeds layouts with a known truth and asserts no verified price differs from it: multi-column tiles, price left / right / below the name, multi-variant tiles, a badge overlapping a neighbour, a rival name within reach (Fix A), outlined price lettering (Fix B) and its controls.
- `test_r2_review` (13 tests, 1.4.0) covers `reviewReasons`, the rejected sheet with unattached price-like tokens, the refused decision on an unattached row, and anchored decisions (same tile, relocated, orphaned, other page, ambiguous, legacy, superseded, invalid, and an end-to-end rerun that leaves overrides.jsonl untouched).
- `test_review_round` (20 tests, 1.3.0) ports the independent reviewer's layouts: neighbour price as old price, quantity conditions, unbound from markers, unit-price headlines and inconsistent unit prices, deposit, out-of-tile percent badge, whole-euro and small unparsed prices, the brand gate, two prices in one tile, a percent badge attached to its own price, and text that names no condition (size ranges, 3-decimal quantities, coupon footnotes); plus a typed promotion without its value (M9), corrupt overrides (M1), inferred evidence (M5), `--pages` subsets (M10), the reconciliation block and the absence of a confidence key.
- `test_review` covers the review CLI (export/import, formula neutralisation, `--by`, duplicates, all-or-nothing, re-validation).
- `test_fixround` covers validity conflict and page rules, the loyalty programme variants, and unassigned price tokens.
- `test_layout_round` has 7 tests, which fail on 1.1.0 and pass on 1.2.0. They cover:
  - the association audit (editorial column and three-across);
  - loyalty "none" proof (floating bauble, artwork-only marks, discount structure without a mark);
  - percent-only next to an unclaimed price;
  - variant prices and "od X".

(Run from the repo root. `discover -s tests/catalog` does not work because `tests/` has no `__init__.py`.)

The tests build a synthetic 2-page PDF (`tests/catalog/synth.py`), so they need no real catalog.
