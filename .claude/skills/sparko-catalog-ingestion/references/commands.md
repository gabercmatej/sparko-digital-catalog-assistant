# Ingest CLI: commands, contracts, exit codes

**How to call it.** Use `npm run ingest -- <cmd> ...` (equivalent to `npx tsx scripts/ingest/cli.ts <cmd> ...`).

**Global flag.** `--root <dir>` sets the data root (default: the repository). All state lives under `<root>/.ingest/`.

**Output.** Every command prints one JSON object on stdout; progress lines go to stderr.

## Input

| Input | Contract |
|---|---|
| PDF | Regular file (no symlink), non-empty, ≤ 200 MB, starts with `%PDF-`, `%%EOF` in the last 2 KiB, ≤ 400 pages (`SPARKO_MAX_PDF_PAGES`) |
| Folder | Its `*.pdf` files (not recursive), processed in name order |
| Extraction run dir | `run.json` + `records.jsonl` (from `python -m scripts.catalog.extract`) |
| Edition id | Derived from the file name. Override with `--catalog-id <id>`. |

### Edition ids from file names

| File name contains | Catalog id |
|---|---|
| `Katalog_NNNN` | `spar-NNNN` |
| `INTERSPAR` | `interspar-NNNN` |
| `DESPAR_plan(e)t_KOPER` | `despar-koper-NNNN` |
| `MEGA_SPAR_prihranki` | `mega-spar-NNNN` |
| `SPAR_online_katalog` | `spar-online-NNNN` |
| `Specialitet(e)_YYYY` | `specialitete-YYYY` |

## Commands

| Command | Writes | Exit |
|---|---|---|
| `upload <pdf> [--name f.pdf]` | `<root>/.ingest/inbox/<safe name>`. Same sha256 already there → `duplicate`, no copy. Never overwrites. | 0, or throws |
| `discover [--adapter local\|feed\|authorized-source] [--inbox d]` | Nothing (read-only triage, for a scheduler) | 0 nothing new · 3 new edition waiting · 1 rejected/error |
| `ingest <pdf\|folder> [--dry-run] [--catalog-id id] [--allow-partial]` | One run per new PDF in `.ingest/runs/<runId>/`, plus `.ingest/batches/<batchId>.json`. Without `--dry-run`, also a candidate version in `datasets/<version>/`. | 1 if any item was rejected or any run failed |
| `run <source> [--dry-run] [--resume <runId>] [--overrides f]...` | One run. `--resume` re-executes only failed or stale steps. | 1 if the run failed |
| `validate <runId>` | `<run>/quality.json`, `<run>/quality.md` | 1 when the verdict is `blocked` |
| `review <runId> --html` | `<run>/review.html` + `review-assets/`. Static page, opened as file:// | 0 |
| `review <runId> --export [f.csv]` | The CSV (one row per queued record) | 0 |
| `review <runId> --apply f.csv --by <name>` | Appends overrides and audit lines `{pdfSha256, groupId, field, value, by, at, note}` | 1 if any row has a problem |
| `audit <version\|runId> --export f.csv [--n N] [--seed hex]` | Audit sheet: every new/changed offer by default (100 %); `--n N` explicitly lowers it to a seeded sample of ≥ N plus all flagged offers | 0 |
| `audit <version\|runId> --apply f.csv --by <name>` | Signs the audit off, or writes a corrections file | 1 if the audit failed |
| `diff <vA> <vB>` | Nothing | 0 |
| `publish <runId\|version>` | Nothing (plan only) | 1 if refused |
| `publish <runId\|version> --yes --by <name> [--allow-pending]` | Atomically moves `datasets/current.json`, regenerates `src/data/`, appends `datasets/history.jsonl` | 1 if refused (nothing changed) |
| `rollback [--to v] --yes --by <name> --reason "..."` | Same as publish, in reverse. Deletes nothing. | 1 if refused |
| `snapshot-images [--yes --by <name>]` | Plan only without `--yes`. With `--yes`, it does two things. First, it versions the current `src/data/` as `datasets/<version>/` if it proves the change against the live version is image-only (product `image.*`, plus `placements[].geometry` whose `tap` is the unchanged `bbox`; every referenced image exists). Second, it appends the audit entry `image-snapshot`, moves the pointer and appends `snapshot-images` to the history. Undo with `rollback`. | 1 if refused (nothing changed) |
| `repair [--yes --by <name>]` | Re-syncs `src/data/` to the pointer | 2 plan only · 1 refused |
| `status` | Nothing | 1 if the pointer is invalid |

## Run steps (in order)

The pipeline runs 16 steps, each checkpointed in `run.json`:

1. discover
2. fetch
3. checksum
4. dedupe
5. render
6. extract
7. normalise
8. identity
9. knowledge
10. validity
11. validate
12. review
13. assemble
14. diff
15. publish_gate
16. report

## Run guarantees

- **Run ids are content-derived.** The id is `r-<12 hex>`, hashed from the source and the options, and "today" is one of those options. The same input with the same options on the same day gives the same run id: an interrupted run resumes from its last finished step, a finished one is reported as `duplicate` by `ingest` (and is a no-op for `run --resume`). On another day the run id is new, but the page and extract caches are still reused.
- **Caches are content-addressed.** Caches live in `.ingest/cache/{pages,extract}/<pdfSha256[0:16]>-...`. Page renders are reproducible: the same PDF gives byte-identical WebP. `renderVersion` and the extractor version are recorded in the run.
- **Rendering runs in parallel.** Pages render in `min(cpus-1, 4)` worker processes.
- **Interrupted runs resume.** After an interrupt, `run --resume <runId>` continues from the last completed step.
- **Paths are versioned.** Candidate assets go to versioned paths. Product images are `<root>/public/products/<id>.webp`, with `quality` set to `acceptable_source`, `needs_review` or `missing`. An image failure never drops a valid offer.

## Determinism knobs

| Variable | Effect |
|---|---|
| `SPARKO_INGEST_TODAY=YYYY-MM-DD` | Overrides "today" (default: Europe/Ljubljana) |
| `SPARKO_PYTHON` | The Python interpreter to use |
