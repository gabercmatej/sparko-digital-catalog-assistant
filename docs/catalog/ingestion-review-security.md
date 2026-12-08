# Catalog ingestion: review interface and security review (S7 final, Lead 2)

## Decision: no new app route for review

The review interface is the **local static page** `<root>/.ingest/runs/<runId>/review.html`, made with
`npm run ingest -- review <runId> --html`. Corrections are applied with
`npm run ingest -- review <runId> --apply <file.csv> --by <name>`. There is **no new Next.js route**, for three reasons:

1. **The deployment cannot read runs.** A deployed (Vercel, read-only serverless) route cannot see `<root>/.ingest/runs`, which live on the operator's machine.
2. **Nothing to attack on the server.** A local page adds no server upload, write, or path-taking endpoint to production.
3. **The existing admin area stays as it is.** `/skrbnik` and `/api/admin/*` are already admin-only: `src/proxy.ts` `isAdminPath` requires the admin role, and `src/app/skrbnik/page.tsx` re-checks the session. Nothing was added there.

### What the page shows, per review item

| Shown | Source |
|---|---|
| Original page with the source region (bbox overlay) | `review-assets/pages/page-NN.webp` |
| Source crop | Extractor cache `crops/<sha256>.png` |
| Normalised product image and its quality class | Only when the run staged one: `<run>/public/products/<id>.webp` |
| Extracted fields | Review item |
| Missing required fields | Highlighted |
| Conflicts | Failed checks |
| Price confidence | Record |
| Alternatives | See below |
| Decision form | Exports exactly the CLI CSV row |

**Alternatives** are existing products that match by exact identity or as probable (same family, other variant or pack). They are hints only: nothing is merged from the page, and only an exact identity merges, in the pipeline.

**Audit trail.** `review --apply` appends one JSONL line per changed field: `{pdfSha256, groupId, field, value, by, at, note}`. `--by` is mandatory.

**Publishing.** Publishing is a separate command: `publish <runId> --by <name> --yes`. The review page cannot publish.

## Threats and mitigations

| Threat | Mitigation | Where |
|---|---|---|
| Path traversal through run ids or versions | Run ids `^r-[0-9a-f]{12}$` and versions `^\d{8}-[0-9a-f]{12}$` are checked before any path join. | `lib/paths.ts`, `cli.ts` |
| Path traversal through uploaded file names | `safePdfName`: takes the basename, NFKD-normalises to ASCII, keeps only `[A-Za-z0-9._-]`, max 120 characters. The resolved target must stay inside the inbox. The copy uses `COPYFILE_EXCL`, so nothing is overwritten. | `lib/discover.ts` |
| Path traversal through image paths in the page | Every image `src` is relative under `review-assets/`. Crop names must match `^[0-9a-f]{64}$`. Product ids must match `^[a-z0-9][a-z0-9-]{0,159}$`. | `lib/quality.ts` |
| Symlink or device tricks on input | `checkPdf` uses `lstat`: no symlinks, regular files only. | `lib/batch.ts` |
| Malformed or hostile PDF | Before anything parses it: `%PDF-` header, `%%EOF` in the last 2 KiB, non-empty, at most 200 MB (`MAX_PDF_BYTES`). Rendering refuses files over 400 pages (`SPARKO_MAX_PDF_PAGES`) before any page is rendered, with annotations off. Parsing runs in a separate Python process, so a crash fails that step only (safe partial failure, resumable). | `lib/batch.ts`, `assets.py`, `lib/stage.ts` |
| Script or HTML injection from PDF text | All extracted text is untrusted. The page inserts it with `textContent` only (no `innerHTML`). The data is embedded as JSON with `<` escaped. A CSP applies: `default-src 'none'`, script allowed only by sha256 hash, `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`. | `lib/reviewHtml.ts` |
| Data leaving the machine | The page makes no network requests (CSP). The extractor runs with `SPARKO_PAID_API` removed (vision OFF, 0 USD). The pipeline makes no network calls. | `lib/adapters.ts` |
| Upload size and volume | 200 MB per PDF. A manual upload is a local copy into `<root>/.ingest/inbox`; there is no HTTP upload endpoint. | `lib/discover.ts` |
| Unattended publishing | Scheduler entry `discover` is read-only and returns exit 0, 3 or 1. Remote adapters (`feed`, `authorized-source`) are stubs that refuse. `publish` requires `--by` and `--yes`. | `lib/discover.ts`, `lib/release.ts` |
| Publishing a bad candidate | Validation, the gate and the quality verdict all block it. A publish is an atomic pointer swap with a lock. Rollback goes through `rollback --to`. | `lib/release.ts`, `lib/quality.ts` |

## Residual risks (open)

- **PDF parser bugs.** PyMuPDF's own parser bugs are not sandboxed beyond running in a separate process. There is no CPU or time limit on rendering a single page. Mitigation: only process PDFs downloaded by hand from spar.si.
- **No page signature.** `review.html` is not signed. Anyone with write access to the run directory can change what a reviewer sees. Decisions, however, only take effect through `review --apply`, which validates every row.
- **Unauthenticated `--by`.** `--by` is a name the operator enters, not an authenticated identity. The audit trail is honest-operator evidence, not proof of identity.
