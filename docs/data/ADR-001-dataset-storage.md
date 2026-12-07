# ADR-001: Dataset storage stays as versioned JSON files in git (no database in S7)

- Status: accepted for S7 (Lead 3, 2026-12-07)
- Context owner: Lead 3 (product intelligence and data architecture)
- Related: `docs/s7/CONTRACTS.md` §4 (ingest CLI), `scripts/ingest/`, `datasets/`, `src/data/`

## Context

SPARko serves 4 live catalogs (763 products) and 8 historical catalogs (906 products) from static JSON, imported at
build time by `src/lib/catalog`. Until S6, a new catalog meant hand-run scripts that rewrote `src/data/*.json` in
place. Nothing recorded which version was live, and a rollback meant `git revert` followed by a redeploy.

S7 needs repeatable imports, a review queue, publish and rollback, and guaranteed id compatibility. It must add no
new infrastructure: no Postgres, no hosted KV, no scheduler.

## Decision

1. **Immutable, content-addressed versions.** Each version lives in `datasets/<YYYYMMDD>-<sha12>/`. It holds the 7
   data files (`catalog.json`, `historical.json`, `product-knowledge.json`, `catalog-sources.json`,
   `historical-sources.json`, `future-promos.json`, `id-aliases.json`) and a `manifest.json`. The manifest records
   per-file sha256 and bytes, the catalogs and their roles, counts, validation checks, and `builtFrom`: the extract
   runs (PDF sha256, records sha256), the overrides sha256, the git sha and the base version.
   - `<sha12>` is derived from the file hashes, so identical data always gets the same name. Re-ingesting reuses the
     existing directory and never duplicates it.
   - Only a version that passes validation is written to `datasets/`. A dry run or a failed version stays in
     `.ingest/runs/<runId>/dataset/` (gitignored).
2. **One pointer.** `datasets/current.json` holds `{current, previous, publishedAt, publishedBy}`.
   - `ingest publish <v> --yes` and `ingest rollback` only move this pointer, under `.ingest/datasets.lock`.
   - They delete nothing. Old versions stay on disk and in git.
3. **`src/data` is a generated copy of the current version.** The app keeps importing `@/data/*.json` unchanged.
   - Publish and rollback regenerate `src/data` from `datasets/<current>/`. They write only files whose bytes
     differ, so a rollback restores `src/data` byte-for-byte (tested).
   - `ingest status` reports drift: any `src/data` file that differs from the current version. Publish refuses to
     leave drift behind.
   - Why a copy rather than changing the import path: the app, tests, `validate:data` and the V3.1 test alias all
     resolve `@/data/...`. Repointing them is an app-wide change outside Lead 3's scope. The copy costs about 7.4 MB
     in the working tree and nothing extra in git (see 4).
4. **Git deduplicates the duplication.** `src/data/X.json` and `datasets/<v>/X.json` have identical bytes, so git
   stores one blob for both.
   - A new version adds blobs only for the files that changed. `serializeDataset` keeps untouched rows
     byte-identical: `ingest init` refuses to snapshot if the serializer does not round-trip.
   - Under typical S7 churn, each new catalog version adds roughly the size of the files that changed, before zlib
     compression.
5. **Line endings are pinned.** `.gitattributes` sets `src/data/*.json text eol=lf` and `datasets/**/*.json text
   eol=lf`.
   - Without this, `core.autocrlf` on Windows checkouts would rewrite the bytes. Every manifest sha256 would then
     mismatch, `verifyVersion` would refuse publish and rollback, and drift would be reported on a clean tree.
6. **Ids are append-only.** `id-aliases.json` maps a retired id to its replacement. Removing or repointing an alias
   is refused.
   - Publish refuses any version under which an id of the current version would stop resolving (`lostIds`).
   - The saved-items fixture (all 763 live ids) and all 1,669 published ids are checked through publish and rollback
     in `tests/current/ingest-publish.test.ts`.

## Consequences

- Deploying stays the same: a commit of `datasets/` plus `src/data` is a normal build input. Nothing new runs in
  production.
- Rollback of the data is local and instant (pointer + copy). It reaches users only through the normal reviewed
  commit and deploy, which S7 does not perform.
- The repository grows with each published version. Pruning old versions is deliberately **not** implemented,
  because user-facing ids must stay resolvable. Archiving (moving a version out of the tree after its ids are covered
  by aliases) is a later decision.
- Two writers are serialised by an O_EXCL lock file, which is taken over when its owner pid is dead. This is enough
  for one operator on one machine. It is not a distributed lock.

## When to revisit: triggers that justify a database (e.g. Postgres)

Any one of the following, measured rather than guessed, reopens this decision:

1. **Size.** `datasets/` grows past about 250 MB in git, or a single data file passes about 20 MB. That is roughly
   30+ published catalog versions or 10k+ live products. Build-time JSON imports then slow `next build` and the
   serverless bundle noticeably.
2. **Write frequency.** Prices or availability must change more than about once a day, or between deploys (for
   example a SPAR feed or API with intraday updates). A build-and-deploy per change is then no longer acceptable.
3. **Concurrent writers.** More than one operator or machine ingests at the same time, or ingestion moves to a hosted
   job. A file lock cannot serialise those writers.
4. **Per-user data needs joins with the catalog on the server.** Examples: server-side saved lists, price alerts, or
   history queried across users. Upstash keys stop being enough at that point.
5. **Query shape.** Search or analytics need ad-hoc queries over history that an in-memory index cannot answer within
   the p95 budget (for example 52-week price history across all products).
6. **Audit or retention requirements.** Legal or contractual demands, such as a lowest-price-in-30-days obligation,
   might need tamper-evident, queryable records. Git history plus manifests would not satisfy them.

Until a trigger is met, the versioned-JSON design is the simplest system that meets every S7 guarantee.
