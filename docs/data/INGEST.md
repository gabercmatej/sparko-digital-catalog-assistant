# Dataset ingest: operator flow

`scripts/ingest/cli.ts` (`npm run ingest -- …`) turns an extracted catalog into a new immutable dataset version and,
only on a typed human command, makes it the live one. It is local only: no network, no scheduler, no deploy. Nothing
reaches `src/data/` or `datasets/current.json` except through `publish`, `rollback` or `repair`, each with `--yes --by` (rollback also `--reason "<why>"`).

Storage (ADR-001): `datasets/<YYYYMMDD>-<sha12>/` holds the 7 data files and `manifest.json` and is never modified
after it is written. `datasets/current.json` is the pointer; `src/data/` is a byte-identical copy of the pointed-to
version. `datasets/history.jsonl` and `datasets/audit/<version>/log.jsonl` are append-only. Run state lives in
`.ingest/runs/<runId>/`.

Every command takes `--root <dir>`. For practice, use a scratch copy of the repository, never the real `datasets/`.

## The sequence

```sh
# 1. extract (catalog tooling; the PDF is downloaded by hand, spar.si blocks automated download)
npm run extract -- <pdf> --out <outDir>    # --vision off (default): no paid API; see docs/catalog

# 2. ingest run: normalise, mint ids, validate, assemble a version into datasets/ (never publishes)
npx tsx scripts/ingest/cli.ts run <outDir>
#    missing page renders / packshots -> the version stays out of datasets/; add them, then:
npx tsx scripts/ingest/cli.ts run --resume <runId>

# 3. review: decide every queued record (accept | reject, or field + value to correct one field)
npx tsx scripts/ingest/cli.ts review <runId> --export review.csv
npx tsx scripts/ingest/cli.ts review <runId> --apply review.csv --by <name>
npx tsx scripts/ingest/cli.ts run --resume <runId>          # builds the reviewed version

# 4. audit: a human checks the new/changed offers against the PDF
npx tsx scripts/ingest/cli.ts audit <runId|version> --export audit.csv     # all new/changed offers; [--n <N>] lowers it, [--seed <hex>]
npx tsx scripts/ingest/cli.ts audit <runId|version> --apply audit.csv --by <name>

# 5. diff against the live version (ids, aliases, counts)
npx tsx scripts/ingest/cli.ts diff <currentVersion> <version>

# 6. publish: without --yes it only prints the plan
npx tsx scripts/ingest/cli.ts publish <version>
npx tsx scripts/ingest/cli.ts publish <version> --yes --by <name>

# 7. rollback: without --yes it only prints the plan
npx tsx scripts/ingest/cli.ts rollback [--to <version>]
npx tsx scripts/ingest/cli.ts rollback [--to <version>] --yes --by <name> --reason "<why>"
npx tsx scripts/ingest/cli.ts rollback --to <sprint 6 version> --yes --by <name> --reason "<why>" --accept-image-regressions

# any time
npx tsx scripts/ingest/cli.ts status
```

### Review sheet (step 3)

One row per queued record; PDF text in the sheet is untrusted data. Cells that a spreadsheet would run as a formula
(`= + - @`, tab, CR) are written with a leading `'`. Per row: `decision` = `accept` or `reject`, and/or `field` +
`value` to correct one field (repeat the row for a second field). A row is applied entirely or not at all; bad rows are
listed and nothing of them is recorded. Refused on purpose:

- `accept` on `text_looks_like_instructions` (text that reads like an instruction can only be rejected);
- `accept` on `page_size_unknown` (the offer cannot be placed; reject or re-extract);
- `accept` or a field fix on an `invalid_record` (a schema-invalid extractor line can only be rejected).

### Audit sheet (step 4)

The population is every offer of the version that is new or changed against the live version. **By default the sheet
has all of them (100 % human review)**: in S7, 3 of 17 auto-verified INTERSPAR records had a wrong `validTo`, so no
sampling until the extractor's validity reads are proven. To lower it later, pass `--n <N>` explicitly on the export:
with N or fewer offers the sheet still has all of them; otherwise a seeded sample of at least N spread over the catalog
pages (round-robin over `catalog:page`), plus every flagged offer. The chosen N and the seed are printed and logged
(`n`, `sampleSize`, `populationSize` in the sign-off), so a partial audit is visible and the same sample can be drawn
again.

Per row `decision` = `ok`, `wrong` (with `field` + the correct `value`) or `reject`. Every row must be decided. The
sign-off is appended to `datasets/audit/<version>/log.jsonl`: who, when, sample size, population size, seed, ok /
wrong / rejected counts and the sha256 of the sheet. The manifest only references that log; the version files are
never changed.

Any `wrong` or `reject` row fails the audit for that version, for good: a later all-ok sheet does not un-fail it,
because the wrong value is in the version's immutable files. `--apply` writes the corrections as an overrides file in
the run directory and prints the next command:

```sh
npx tsx scripts/ingest/cli.ts run --resume <runId> --overrides .ingest/runs/<runId>/audit-corrections-<sha12>.jsonl
```

That builds a NEW version, which needs its own audit. The live version from before the ingest CLI existed is
grandfathered (`audit: legacy`) by its id and the full sha256 of its files (`LEGACY_VERSIONS` in `audit.ts`): a
directory with that name but other bytes is not legacy and needs a human audit like any other version.

## Product images (S8)

The `assets` step (`scripts/ingest/assets.py`, local tools only: pymupdf, Pillow, numpy, OpenCV) stages one image per
new product. Per product it tries, in order:

| # | Candidate | Source string | Rejected when |
|---|---|---|---|
| 1 | `embedded`: the PDF's own picture drawn at the extractor's packshot rect | `embedded:xref=N@pP[x0,y0,x1,y1]` | `no_packshot_rect`, `no_embedded_match`, `page_clipped`, `edge_contact:<sides>`, `opaque_background`, `low_res`, `banner`, `near_blank`, `empty`, `differs_from_print:<d>` |
| 2 | `mask`: the printed packshot with the border-connected white keyed out | `mask:keywhite(tol=18):<crop>` | `background_not_white:<share>`, `no_packshot`, `edge_contact:<sides>`, `low_res`, `banner`, `near_blank`, or `overprinted_or_clipped` when the embedded picture differed from the print |
| 3 | `page_crop`: the printed packshot region | `page_crop:<where>` | `no_packshot`, `banner`, `near_blank`, `empty`, `overprinted_or_clipped` |
| 4 | `offer_box`: the whole offer box | `offer_box:pP[...]@150dpi` | always (`offer_box_needs_review`), kept for the reviewer only |

Every candidate is recorded with its source, the sha256 of its pixels and its rejections. The first acceptable one is
staged in `assets.json` with quality `acceptable_source`, but **the dataset shows the product as `needs_review` (a
placeholder) until a reviewed `restore` decision says otherwise**: an automatic candidate is a proposal nobody has looked
at. With no acceptable candidate the product is `needs_review` (the first candidate image is kept for the reviewer) or
`missing`; the app shows a placeholder for all of these.

**Reviewed decisions.** `scripts/catalog/images/decisions.jsonl` (append-only, the latest line per product id wins) is
read by ingest and validation and never written by them. Its sha256 is an input of the `identity` step (PDF sources) and
of `validate`, so a new decision line takes effect on the next `run`/`run --resume` without a manual reset. A
`placeholder` decision keeps the product a placeholder even if a new candidate looks acceptable. A `restore` decision is
honoured only when **all** of these hold, otherwise the product stays a placeholder ("restore not honoured: <why>"):

- every review is a `pass`, and there are **at least two, by two different named reviewers, none of them the producer**;
- no reviewer reported an unsafe defect (`cut_off`, `partial_product`, `wrong_product`, `name_mismatch`, `price_badge`,
  `text_contamination`, `neighbour_contamination`);
- the quality is restorable and not above the reviewed ceiling, `masterSha256` is a 64-hex sha256, and the reviewed asset
  files exist.

The ingest reader (`scripts/ingest/lib/imageDecisions.ts`) checks in the same order as `valid_restore` in
`scripts/catalog/images/recover.py`, and additionally refuses a review without a reviewer name, a non-restorable ceiling
and a missing pixel sha256.

What `tests/current/ingest-image-step.test.ts` shows, no more: (a) on a fixture run with no image step, the log is kept
byte-identical and `image_decisions` is enforced through publish, rollback, re-import, reprocessing and a duplicate
import; (b) on a synthetic 3-page PDF (seeded extractor page cache, no live extraction), the image step applies a valid
restore, a placeholder and a refused restore (unsafe defect) on the next run, on reprocessing from `extract` and on a
re-import after rollback, with the same version and bytes each time, and a second import of the same PDF is a
`duplicate`. A product printed twice gets two product ids (`<id>`, `<id>-2`); a decision for one never carries over to
the other, which needs its own line and stays a placeholder until then.

**Missing validity blocks the run.** Validity dates are never guessed. If the extractor cannot read the printed catalog
window, the run stops with `catalogMeta.validFrom/validTo missing; the printed validity is required (never guessed)`;
there is no flag to type a window in. A human checks the PDF: if it prints a window the extractor missed, that is an
extractor fix (`scripts/catalog/extract/meta.py`) verified against the print; if it prints none, the catalog is not
ingested. If single offers have no window (`N offer(s) of <catalog> have no usable validity window`), the reviewer
supplies the printed `validFrom`/`validTo` for those records as field corrections (review sheet `field` + `value`, or
an overrides file with `run --resume <runId> --overrides <file>`), copied from the print, never estimated.

**Validation.** Two checks apply to every dataset, not only new products:

- `image_metadata`: every live product has `src`, positive `width`/`height` and an image state;
- `image_decisions`: no product contradicts its reviewed decision (shown image for a placeholder decision, other src or a
  better quality than reviewed for a restore). An unreadable log line fails the check.

`validate`, the run report (`quality.md`) and the `validate` step output list **factual** checks (ids, prices, dates,
identities, sources, audit) and **visual** checks (`image_metadata`, `image_quality`, `image_decisions`, `assets`)
separately. A version needs both. `publish --yes` needs a named approver `--by <name>`.

A `rollback` to the grandfathered sprint 6 release (no image states, older pictures) is refused unless the operator adds
`--accept-image-regressions` to `--yes --by <name> --reason "<why>"`: without it the refusal names the rules and the
number of products that would show images the S8 rules reject. With it, the plan prints one warning per rule and the
history line carries `pre-S8 image rules not met: ...` and `imageRegressionsAccepted` (rules, product count). Any other
release that breaks these rules is refused.

Emergency rollback past a later image decision: the decision log is global, so a decision logged after a release
(e.g. `placeholder` for a product it still shows) makes `image_decisions` fail for that release too. If the target was
live before (it is `current`/`previous` or appears in `datasets/history.jsonl`), the rollback is refused with a message
naming the failing ids and pointing to `--accept-image-regressions`; with the flag it goes ahead, prints a boxed
`WARNING` listing the product ids that will show images the log forbids, and the history line records
`image decisions overridden (--accept-image-regressions): <ids>` and `imageRegressionsAccepted`. Only this check is
waived; every other gate still applies, a never-published version is still refused, an unreadable decision log still
refuses, and `publish` never accepts the flag. Publish a fixed version as soon as possible afterwards.

## Image-only snapshots (`snapshot-images`)

An image migration does not change offer data: new packshot paths, quality labels, variants or crops, written straight into `src/data/` by the image tooling. It is versioned with:

```sh
npx tsx scripts/ingest/cli.ts snapshot-images                       # plan: proof, asset check, version id
npx tsx scripts/ingest/cli.ts snapshot-images --yes --by <name>     # version it and move the pointer
```

This is the only sanctioned way to version such a change. It refuses unless it proves all of the following against the live version:

- The set of files, catalogs and product ids is identical.
- Every non-image field of every record is deep-equal (prices, names, validity dates, units, placements' bbox, ...).
- The only differences are:
  - product `image.*` fields (`src`, `width`, `height`, `quality`, `variants`, `sourceCrop`, `provenance`);
  - `placements[].geometry` whose `tap` box equals the unchanged `bbox`. Geometry is derived from the same page image, so it is counted separately.
- Every referenced product image exists, with the recorded size.

A refusal lists the differing fields by class, with examples. Nothing else is written.

On success it does the following:

- it writes the version (manifest + hashes, `base` = the live version), verified like any other version;
- it appends an `image-snapshot` entry to `datasets/audit/<version>/log.jsonl`. The entry carries the note `image-only snapshot, no offer data changed, N image fields changed`, plus the sha256 of both versions' files;
- it moves the pointer and appends `snapshot-images` to the history.

The snapshot's audit state is `image_only`:

- It is a release only while its files and its base's files still match the recorded digests, the base is itself a release (legacy, passed or image_only), and the proof still holds.
- `publish` accepts it only over its own base.
- `rollback` restores the base byte for byte.

**It does not replace the human audit for offer data.** Any offer change goes through `ingest run`, review and audit.

## What each gate refuses

`publish <version>` changes nothing and exits 1 when any of these holds (all reasons are listed together):

| Refusal | Way out |
| --- | --- |
| `--yes` without `--by <name>` | add `--by` |
| version files do not match their manifest | the version was altered on disk; rebuild it with `ingest run` |
| `build validation failed` (manifest) | the version was never publishable; fix and `run --resume` |
| `re-validation at publish time failed` | validation is run again against the current live version; fix the data or assets |
| ids of the live version would stop resolving / aliases removed | keep the ids (retire, don't delete) |
| `no human audit` | step 4 |
| `the audit by X failed` | apply the corrections file, audit the new version |
| `the audit is stale` | export and audit again |
| `N schema-invalid extractor line(s)` | reject them in review or re-extract; `--allow-pending` does not cover them |
| `N review item(s) … are pending` | decide them, or `--allow-pending --by <name>` (recorded in the history) |

Without `--yes` the plan is printed: dataset diff, audit state, pending counts, offer counts (+added, -removed,
~changed) and the first 20 offer changes. The full per-offer diff is written to
`.ingest/runs/<runId>/publish-diff-<version>.txt`.

`rollback` (to `previous`, or `--to <version>`):

| Refusal | Way out |
| --- | --- |
| no `--by <name>` | add `--by` (without `--yes` the plan is still printed) |
| no `--reason "<text>"` | add `--reason` (non-empty, max 200 characters; recorded in the history) |
| target files do not match their manifest | pick another target |
| `failed its build validation` | that version was never publishable |
| `re-validation of <target> failed` | the target no longer validates (e.g. a missing asset); fix or pick another |

Rollback deletes nothing; ids that only the rolled-back version had are listed (`lostIds`) so the loss is visible.
The history is only ever appended to.

## Crash recovery

`publish` and `rollback` work in this order: stage all files in `.ingest/staging-*`, check their sha256 against the
manifest, rename them over `src/data/` one by one, write `datasets/current.json`, append to `datasets/history.jsonl`.
A lock (`.ingest/datasets.lock`) keeps two commands from interleaving. A lock left by a dead process is taken over;
the takeover is serialised by `.ingest/datasets.lock.takeover` and only removes the exact stale bytes it judged, so two
commands cannot both take it over. An unreadable lock counts as stale only after 5 s (its creator may still be writing).

After a crash, `status` shows `healthy: false` with the cause:

- `srcDataDrift`: some `src/data` files differ from the pointer's version (crash during the swap, before the pointer moved);
- `historyMatchesPointer: false`: the pointer moved but the history line is missing;
- `leftoverStaging`: a staging directory was left behind.

To heal, either of these, both safe to repeat:

```sh
npx tsx scripts/ingest/cli.ts repair --yes --by <name>            # re-syncs src/data to the pointer, records it
npx tsx scripts/ingest/cli.ts publish <version> --yes --by <name>  # simply finish the interrupted publish
```

`repair` never moves the pointer: if the crash happened before the pointer was written, `src/data` returns to the
still-live version and the publish can be run again. Re-running `publish` of the version that is already current
only re-syncs `src/data` (a no-op when nothing drifted). Every repair is appended to the history, with `--by` and the
audit that covers the version.

`repair` (like a `publish` or `rollback` re-run) refuses and changes nothing unless the pointer names a release: its
files match its manifest, its build validation passed, and a human audit passed (checked against the base it
was signed off on) or it is the grandfathered sprint 6 version. A hand-edited `datasets/current.json` that names
anything else is not "repaired": move the pointer with `publish` or `rollback --to`, which run the full gates. Without
`--yes`, `repair` only prints the plan. A `rollback --to <version>` target needs the same audit as a publish. The
pointer must name an existing version id (`YYYYMMDD-<12 hex>`); anything else is rejected before any file is read.
