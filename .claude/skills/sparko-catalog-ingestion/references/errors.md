# Errors and recovery

Every refusal changes nothing. Fix the cause and repeat the command: all commands are safe to re-run.

| Symptom | Cause | Recovery |
|---|---|---|
| `rejected` with reason `not a PDF (no %PDF- header)` / `truncated or damaged (no %%EOF trailer)` / `empty file` / `… MB is over the 200 MB limit` / `symbolic links are not followed` / `not a regular file` | Broken or wrong file | Download it again by hand. The rest of the batch still ran. |
| `input error: PDF has N pages (limit 400)` | Not a leaflet, or a hostile file | Check the file. Raise `SPARKO_MAX_PDF_PAGES` only for a genuine leaflet. |
| `duplicate`: `same bytes as … in this batch` / `already catalog … in <version>` / `already extracted into …` / `edition … is already in …` | Already ingested | Nothing to do. For a corrected reissue, use `--catalog-id <new id>`. |
| `duplicate`: `already ingested by <run> into candidate <version> (not published: continue with that run)` | The same bytes (under any catalog id) already built an unpublished candidate on the current base | Continue with that run: `validate`, `review`, `audit`, `publish <version>`. A candidate on an older base, or one whose version was deleted, is rebuilt. |
| `duplicate`: `already dry-run as <run>; re-run without --dry-run` | A finished dry run of the same bytes and id | Run `ingest` without `--dry-run`. An interrupted (running or failed) run is resumed instead. |
| `unknown edition name "…"` | The file name matches no edition rule | Run it alone with `--catalog-id <id>` |
| `AdapterNotConfigured` | The `feed` and `authorized-source` adapters are stubs | Use a manual download with `upload` / `ingest`. Do not fetch spar.si. |
| `extractor_unavailable` | `scripts/catalog/extract` is missing, or Python is not found | Set `SPARKO_PYTHON`, or pass an extraction run dir to `run` |
| `extractor_failed: exit N` | The extractor crashed on this PDF | Read the stderr tail in `run.json`, then use `run --resume <runId>` |
| Run `failed` at `render` / `extract` | Process interrupted or crashed | `run --resume <runId>`. Finished steps and cache entries are reused. |
| `validate` verdict `blocked`: "missing or not WebP" | Page or product images are missing | Re-run the render step (`--resume`). Check `<run>/assets.json`. |
| Verdict `needs_review` | Records are waiting in the review queue | `review --html`, then `review --apply ... --by`, then `run --resume` |
| `--apply needs --by` | Anonymous decision | Add `--by <name>` |
| `key X is not in the review queue` | The CSV belongs to another run | Export from the right run id |
| `run … was a dry run; its version is not in datasets/` | A dry run cannot be published | Re-run `ingest` without `--dry-run` |
| publish `no human audit` / `audit is stale` / `pending review items` | A gate failed (see `docs/data/INGEST.md`) | Audit the version, or decide the items, or use `--allow-pending --by` (recorded) |
| `status` `healthy: false` after a crash | The crash happened mid-swap | `repair --yes --by <name>`, or re-run the same `publish --yes`. Both are idempotent. |
| Lock held | Another ingest command is running | Wait. A lock from a dead process is taken over safely. |

## Partial failure

- **One bad PDF does not stop a batch.** Later PDFs build on the last good version, and the batch manifest lists each item's outcome.
- **A partial extraction never becomes publishable on its own.** If not every page was extracted, the version stays in the run directory and the gate reports `partial extraction (n/N pages)`. Either re-extract, or (as a deliberate operator decision) re-run with `--allow-partial`.
- **A price-uncertain record is never published as priced.** It waits in the review queue.

## Rollback

- **What it does.** `rollback` moves the pointer back to the previous release, or to `--to <version>`, and regenerates `src/data/`.
- **What it keeps.** Nothing is deleted. Ids lost by the rollback are listed in `lostIds`, and the history is append-only.
- **Authorisation.** Rollback is separately authorised, exactly like publish.
