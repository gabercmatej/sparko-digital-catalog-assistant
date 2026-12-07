# Running the extractor

All commands run from the repo root with `PYTHONIOENCODING=utf-8`.

## Extract a catalog (one command)

```
python -m scripts.catalog.extract <catalog.pdf> --out <runDir> [--catalog-id spar-4926]
       [--pages 1-8] [--resume] [--vision off|cache-only|on] [--budget-usd N] [--quiet]
```

- `--pages` is 1-based and inclusive, for example `3`, `1-8` or `1,4,9-12`. `complete=true` in run.json means every *requested* page is done.
- `--resume` reuses `pages/<n>.json` when it matches pdfSha256, pipelineVersion, catalogId, vision mode and the meta hash. Run `--pages 1-4` and then `--resume` with no `--pages`: only pages 5..N are extracted, and the output is byte-identical to a single full run.
- `--catalog-id` defaults to a slug of the file name.
- Exit codes: **0** done (review items are normal), **2** input error (missing or unreadable PDF, bad `--pages`, vision refused), **3** internal error (traceback on stderr).

## Outputs (`<runDir>/`)

| File | Contents |
|---|---|
| `records.jsonl` | one record per offer group, sorted (page, groupId) |
| `review/queue.jsonl` | the `needs_review` records, each with a plain-language `question` |
| `run.json` | the run report: counts by state and stateReason, pages, pagesResumed, timings, vision summary (calls / cacheHits / usd), recordsSha256, overridesApplied, catalog meta |
| `pages/<n>.json` | per-page resume units |
| `crops/<sha>.png` | packshot and vision crops, content-addressed |
| `overrides.jsonl` | reviewer decisions, re-applied on every rerun |

## Review loop

```
python -m scripts.catalog.extract review <runDir> --export review.csv
# reviewer fills decision / corrected values in the CSV
python -m scripts.catalog.extract review <runDir> --from-csv review.csv --by <name> [--out overrides.jsonl]
python -m scripts.catalog.extract review <runDir> --apply overrides.jsonl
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
python -m unittest tests.catalog.test_pipeline tests.catalog.test_bench tests.catalog.test_review tests.catalog.test_fixround tests.catalog.test_layout_round
```

This runs 42 tests in pipeline 1.2.0.
- `test_fixround` covers validity conflict and page rules, the loyalty programme variants, and unassigned price tokens.
- `test_layout_round` has 7 tests, which fail on 1.1.0 and pass on 1.2.0. They cover:
  - the association audit (editorial column and three-across);
  - loyalty "none" proof (floating bauble, artwork-only marks, discount structure without a mark);
  - percent-only next to an unclaimed price;
  - variant prices and "od X".

(Run from the repo root. `discover -s tests/catalog` does not work because `tests/` has no `__init__.py`.)

The tests build a synthetic 2-page PDF (`tests/catalog/synth.py`), so they need no real catalog.
