---
name: sparko-catalog-ingestion
description: Add a new SPAR / INTERSPAR / DESPAR leaflet PDF (or a folder of them) to SPARko's catalog data with the local ingest CLI. Covers integrity and duplicate checks, edition id, extraction, images, price and validity checks, the review queue and review page, the quality report, the human audit, and the separately authorised publish and rollback. Use when someone says "add / ingest / import a catalog", "new leaflet", "katalog", "review queue", "publish or roll back a dataset version", or asks why an ingest run is blocked.
---

# SPARko catalog ingestion

One PDF or folder in, one reviewed candidate out. **Publishing is a separate, human-authorised step: never run `publish --yes` or `rollback --yes` unless the user explicitly authorises that exact command.** Everything runs locally with no network and 0 USD (vision is off and the paid-API env var is removed).

## Before you start

- **Use a temp root.** Trials and demos run against a temporary `--root <dir>` (a copy containing `datasets/`, `src/data/`, `public/`), never the repository. Only the real operator flow uses the repository root.
- **Never fetch spar.si automatically.** spar.si returns 403 (Cloudflare) to automated requests, so do not script or retry fetches. The operator downloads the PDF by hand, then either:
  - `npm run ingest -- upload <pdf>` (puts it in `<root>/.ingest/inbox`), or
  - points `ingest` at the file or folder directly.
- **Python** needs `pymupdf` and `Pillow`, and the extractor needs `scripts/catalog/extract`. `SPARKO_PYTHON` selects the interpreter.

## The flow (exact commands)

```sh
npm run ingest -- ingest <pdf|folder> --dry-run [--root <tmp>]   # 1. triage + full run, writes nothing to datasets/
npm run ingest -- validate <runId>                               # 2. quality report (exit 1 = blocked)
npm run ingest -- review <runId> --html                          # 3. open review.html, decide, download CSV
npm run ingest -- review <runId> --apply <file.csv> --by <name>  #    applies decisions (audit trail), then:
npm run ingest -- run --resume <runId>                           #    re-runs only what changed
npm run ingest -- ingest <pdf|folder>                            # 4. real run: candidate version in datasets/ (not live)
npm run ingest -- audit <version> --export audit.csv             # 5. human checks EVERY new/changed offer against the PDF
npm run ingest -- audit <version> --apply audit.csv --by <name>
npm run ingest -- publish <runId|version>                        # 6. plan only (diff, counts, gate)
npm run ingest -- publish <runId|version> --yes --by <approver>  #    ONLY when explicitly authorised
npm run ingest -- rollback [--to <version>] --yes --by <name> --reason "<why>"   # 7. undo, separately authorised
                                                                 #    to the sprint 6 release also --accept-image-regressions
npm run ingest -- status                                         # health, pointer, lock, at any time
```

**Read the JSON output.**

- `ingest` prints `items[].status`, which is `new`, `duplicate` or `rejected`. Each item names its run as `runId`.
- `next` lists the commands that come next.
- The exit code is non-zero if any item was rejected or its run failed.

## What to check at each step

1. **Triage.**
   - A PDF that was already ingested (same sha256, or same edition id) is a `duplicate` and is skipped. It is never ingested twice. That includes an unpublished candidate built from the same bytes on the current base, under any catalog id.
   - A broken file is `rejected` with a reason. The rest of the batch continues.
2. **validate.** The verdict is `ready_for_audit`, `needs_review` or `blocked`.
   - Report the numbers from `quality.md`: records, manual review share, price evidence coverage, image quality classes and the gate reasons.
3. **Review.**
   - The pipeline never guesses.
   - A price-uncertain record stays out of the priced offers until a human decides it.
   - Probable identity matches are hints only. Only an exact identity merges.
4. **Audit.** The export holds every new or changed offer (100 % human review is the default since S7: 3 of 17 auto-verified INTERSPAR records had a wrong `validTo`). `--n <N>` lowers it to a seeded sample, but only when the user explicitly asks; say so in the report.
5. **Never hand-edit** `datasets/`, `src/data/` or `datasets/current.json`. Use the CLI, which validates, locks and records history.

## Product images (S8)

The `assets` step stages one image per new product with local tools only (pymupdf, Pillow, numpy, OpenCV; no model, no vision API, no network).

- **Candidate order:** `embedded` (the PDF's own picture at the packshot rect) -> `mask` (the printed packshot, white background keyed out) -> `page_crop` -> `offer_box` (always rejected, for review only). The first acceptable candidate is staged (at most `acceptable_source` in `assets.json`: `staged`, `selected`, `candidates`), but **the dataset shows it as `needs_review` until a reviewed `restore` in `decisions.jsonl`** says otherwise: an automatic candidate is a proposal nobody has looked at, and the S8 demo on spar-4026 showed page crops that pass every shape check yet carry price badges, recipe portraits or only a price tag.
- **Every candidate is recorded** with its `source` (e.g. `embedded:xref=12@p0[...]`, `mask:keywhite(tol=18):...`, `page_crop:...`), its `sha256` and its rejections (`banner`, `low_res`, `near_blank`, `edge_contact:<sides>`, `differs_from_print:<d>`, `overprinted_or_clipped`, `background_not_white:<share>`, `no_packshot`, ...).
- **No acceptable candidate -> `needs_review`** (or `missing` when there is no picture at all). The app shows a placeholder for both. Never pick a candidate by hand to make a number look better: a placeholder beats a wrong picture.
- **Reviewed decisions win.** `scripts/catalog/images/decisions.jsonl` (latest line per product id) is read, never written, by ingest; its sha256 is an input of the `identity` (PDF) and `validate` steps, so a new line takes effect on the next run. A `placeholder` decision keeps the product a placeholder. A `restore` is honoured only with **two independent passing reviews** (two different named reviewers, neither the producer, every review a pass), no unsafe defect (`cut_off`, `partial_product`, `wrong_product`, `name_mismatch`, `price_badge`, `text_contamination`, `neighbour_contamination`), quality within the reviewed ceiling, a pixel sha256 and its reviewed asset on disk; otherwise the product stays a placeholder.
- **What the tests show** (`tests/current/ingest-image-step.test.ts`), no more: on a fixture run (no image step) the log is kept and enforced through publish, rollback, re-import, reprocessing and a duplicate import; on a synthetic PDF with a seeded extractor page cache (no live extraction) the image step applies restore / placeholder / refused restore on the next run, on reprocessing and on re-import after rollback. A product printed twice is two products (`<id>`, `<id>-2`), each needing its own decision line.
- **validate** refuses a dataset where any live product lacks `src`, `width`, `height` or an image state (`image_metadata`), or contradicts a decision (`image_decisions`). The report lists **factual** checks (ids, prices, dates, sources, audit) and **visual** checks (image metadata, quality, decisions, assets) separately; both must pass.
- **Missing validity blocks the run; it is never guessed.** `catalogMeta.validFrom/validTo missing; the printed validity is required (never guessed)` means the extractor could not read the printed catalog window: check the PDF; there is no flag to type a window in (a window the extractor missed is an extractor fix verified against the print; no printed window means the catalog is not ingested). `N offer(s) ... have no usable validity window` means single offers lack dates: the reviewer supplies the printed `validFrom`/`validTo` as field corrections (review sheet or `run --resume <runId> --overrides <file>`), copied from the print. Report it; never estimate.
- **publish** needs `--yes` and a named approver `--by <name>`. A `rollback` to the grandfathered sprint 6 release is refused unless `--accept-image-regressions` is added (the refusal gives the number of affected products); with it, the plan warns for each S8 image rule it predates and the history records the acknowledgement (`imageRegressionsAccepted`).
- **Emergency rollback past a later image decision.** The decision log is global, so a decision logged after a release can make `image_decisions` fail for the previously published version too. A rollback to a version that was live before is then refused with the failing ids; `--accept-image-regressions` (separately authorised, like any `rollback --yes`) lets it through with a loud `WARNING` listing those ids and a history note. Nothing else is waived: never-published versions and an unreadable log still refuse, and `publish` never takes the flag. Tell the user to publish a fixed version right after.

## Image-only changes: `snapshot-images`

`npm run ingest -- snapshot-images` (plan) and `npm run ingest -- snapshot-images --yes --by <name>` are **the only sanctioned way to version an image migration** (new packshot paths, image quality labels, variants, crops) that was made directly in `src/data/`.

- It versions the current `src/data/` ONLY if it proves the change against the live version is image-only. The set of files, catalogs and product ids, and every non-image field of every record (prices, names, validity dates, units, ...), must be deep-equal.
- Allowed to differ:
  - the product `image.*` fields;
  - `placements[].geometry`, but only with `geometry.tap` equal to the unchanged `bbox`.
- Every referenced product image must exist in `public/` with the recorded size.
- Anything else is refused with a per-field diff summary. Offer data changes need a normal pipeline run and the human audit.
- It writes the version through the same machinery as `publish`, and appends an audit entry `image-only snapshot, no offer data changed, N image fields changed` plus a `snapshot-images` history line.
- It is undone by `rollback`.
- **It does not replace the human audit for offer data.** The snapshot inherits the audit state of its base (legacy or passed), never more. Run it only when the user authorises that exact command, like `publish --yes`.

## Reference (read on demand)

- [references/commands.md](references/commands.md): every command, its inputs, outputs, files written and exit codes.
- [references/errors.md](references/errors.md): every refusal and failure, and how to recover from it (resume, partial runs, crash repair).
- [references/lifecycle.md](references/lifecycle.md): editions and ids, catalog states, retention, dates, and saved products.
- `docs/data/INGEST.md`: the operator flow, the review and audit sheets, and the gate tables.
- `docs/catalog/ingestion-review-security.md`: the review interface and its security review.

## Report back

State the following:

- the run ids and the verdict;
- the counts;
- which steps ran from cache;
- whether anything reached `datasets/`.

Say "implemented" versus "verified" honestly. Do not claim a publish happened unless `publish --yes` printed `done: true`.
