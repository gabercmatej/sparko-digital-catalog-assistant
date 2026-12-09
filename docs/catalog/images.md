# Product images (S7 final, pipeline 2.0.0, assets v2)

## Visual standard
- Square canvas, transparent background (UI shows it on white), whole product, centred, 10 % padding per side (spec range 8–12 %), with a consistent scale: the content is fitted to the padded box.
- No neighbouring products, price badges or catalogue text. The UI uses `object-fit: contain`, never `cover`.
- WebP at quality 82. Exported sizes are 160 / 320 / 640 px. A size is exported only if the content upscale is at most 2.0×, so low-resolution sources get fewer sizes instead of blurred ones.
- Sizes were chosen by measurement. Call-site display widths are 48–160 CSS px (thumb 48, row 64, carousel/mini 96, card 160). At DPR 2–3 that is about 96–480 device px, which the 160/320/640 set covers.
- Exported sets: [160,320] for 495 products, [160,320,640] for 233, [160] for 35 (763 total).
- No generative imagery. Every pixel comes from the catalogue PDF.

## Extraction (local, scripts/catalog/images)
1. **Embedded image with a soft mask**, composited with PyMuPDF. Kind `cutout`.
2. **Embedded image without a mask.** Kind `whitebg` when the border is near-white, otherwise `photo`.
3. **High-resolution render of the region** as a fallback. Kind `render`.
4. **Segmentation** is not used. GrabCut was tried on render-kind items such as bananas. It left table residue, and products cut by the photo frame stay cut, so it is not reliable enough to publish (see LIMITS).

Assets live at `public/products/v2/<pid>/<size>.webp`. The source crop is kept at `public/products/v2-source/<pid>.webp` for "show in catalogue" and for review. Legacy `public/products/*.webp` files are never rewritten.

## Data (contract C1, additive)
- Each product gets `image: {src, width, height, quality?, variants?, sourceCrop?}`.
- Each placement gets `geometry?: {visual, tap, offer?, highlight}`, normalized to 0–1 of the page. The legacy `bbox` is untouched.
- If geometry is absent, the UI uses the legacy bbox. If quality is absent, it is treated as `acceptable_source`.
- The UI renders product images only through `<ProductImage product size />` (src/components/product/ProductImage.tsx). It shows a neutral fallback for `needs_review`, `missing` and load errors. The catalogue page stays reachable through the existing page link.

## Quality states
A defect counts if at least one of the two reviewers flags it.

| Visual consensus (2 independent reviewers) | Source kind | State |
|---|---|---|
| both report no defects | cutout / whitebg | `verified_clean` |
| both report no defects | photo / render | `acceptable_source` |
| any unsafe defect* | any | `needs_review` (fallback shown) |
| cosmetic defects only | any | `acceptable_source` |
| fewer than 2 reviews | any | `needs_review` |
| nothing built | — | `missing` |

\* Unsafe defects: cut_off, partial_product, wrong_product, name_mismatch, price_badge, text_contamination, neighbour_contamination. The rubric is in handover/s7-final/images/RUBRIC.txt.

## CLI
```
python -m scripts.catalog.images build [--catalogs a,b] [--only id,..] [--dry] [--force]
python -m scripts.catalog.images sheets {before|after} --out DIR [--per-sheet 24]
python -m scripts.catalog.images apply [--reviews DIR] [--catalog PATH] [--dry]
python -m scripts.catalog.images apply --revert [--catalog PATH] [--dry]
```
- `apply` records the original image objects in `scripts/catalog/images/legacy-images.json`.
- `--revert` restores them and removes geometry. A round trip (apply, then revert) on catalog.json was verified to be byte-identical.
- `--catalog` lets Lead 2 apply the migration to a staged dataset copy.
- **Not wired into `npm run ingest` (S7 final, item 5).** The ingest pipeline gives new products the measured
  class from `stageImages` (at most acceptable_source; `needs_review` until staged), and `validate` refuses new
  products without `image.quality`. Running `apply --catalog <run>/dataset/catalog.json` between assemble and
  validate is not done automatically because:
  - `apply` only touches products in `manifest.json`, which `build` writes for the 4 pilot catalogues
    (`source.PILOT`); a new catalogue needs a `build --catalogs <id>` step that reads the run's PDF and crops first;
  - the reviewed states come from the visual review files in `<worktrees>/handover/s7-final/images/reviews`
    (outside the repo); without them every product becomes needs_review;
  - `apply` writes `scripts/catalog/images/legacy-images.json` in the repo, which an ingest run must not change.
  To do it by hand: `build --catalogs <id>`, review, then `apply --catalog <run>/dataset/catalog.json`, then
  `npm run ingest -- validate <run>`.

## Results (4 pilot catalogues, 763 products, 2 reviewers each, Sonnet visual reviewers)

| Measure | Before (v1 assets) | After (v2 assets) |
|---|---|---|
| Consensus pass | 57/763 | 491/763 (64 %) |
| At least one reviewer passes | 178/763 | 638/763 |

- **Final states:** verified_clean 399/763, acceptable_source 235/763, needs_review 129/763, missing 0/763 (Lead 1). After A-05 (builder flags `region_render` / `far_from_offer` force needs_review), the live data has verified_clean 171, acceptable_source 393, needs_review 199, missing 0. Geometry is on 763/763 placements.
- **Target "≥95 % meet the standard" is NOT met.** Main remaining defects (flagged by at least one reviewer): coloured_background 143, neighbour_contamination 72, excess_empty_space 56, cut_off 27.

## S8 placeholder recovery (`recover`, assets v3)

All the work runs from the worktree root:
`python -m scripts.catalog.images recover <cmd>`. Set `SPARKO_PDF_DIRS` to the folder that holds the catalogue PDFs (read-only).

```
recover cands   --out DIR [--state needs_review] [--catalogs ..] [--pids ..]   # per product: embedded PDF xrefs (+smask/keywhite), S7 v2, S6, page crop, context.png
recover custom  --out DIR --pid ID --key qN --box x0,y0,x1,y1 [--raw] [--xrefs ..]   # extra page crop; box in page fractions; default "clean" drops text/vector art (not raster badges)
recover sheet   --proposals P.jsonl --cands DIR --out DIR   # review sheets (candidate as the app shows it + page context), index.json
recover sample  --out DIR [--n 80] [--seed 8] [--pids ..]   # random QA sheets of already-shown images
recover record  --proposals P.jsonl --reviews a.jsonl,b.jsonl --cands DIR   # -> scripts/catalog/images/decisions.jsonl
recover build   [--decisions F] [--check]            # re-render each restore, verify masterSha256, write public/products/v3/<pid>/<sha12>/
recover apply   [--decisions F] [--catalog PATH] [--dry]   # rewrite products[].image for decided products only
```

**Decisions** (A-07) are kept in `scripts/catalog/images/decisions.jsonl`. There is one line per productId, and the last line wins. Each line holds:
- the recipe and `masterSha256`
- the ceiling
- the quality
- every review (by, verdict, defects, note)
- the `before` image object

Because `build` refuses pixels whose sha differs from the recorded one, a verdict can never attach to different pixels.

**A restore is only applied when all of these hold:**
- No review fails it.
- No review lists an UNSAFE defect: cut_off, partial_product, wrong_product, name_mismatch, price_badge, text_contamination or neighbour_contamination.
- At least 2 distinct reviewers pass it, and neither of them is the producer.
- The quality is at or below the ceiling.

The **ceiling** is verified_clean only for an embedded image with an alpha mask, or a white key without edge contact, or an S7 cutout with no hard flags. Everything else is capped at acceptable_source, and any cosmetic defect also caps it there.

If a restore fails these checks, the product keeps its placeholder (needs_review), and the reason is recorded.

**No generative fill or inpainting.** Pixels come only from the PDF, the S6 assets or the S7 assets.

### Publishing a recovery (human step)

`src/data` must always equal the dataset that `datasets/current.json` points at; the ingest health checks and tests treat any other state as drift. For that reason the branch carries the decisions and the v3 assets, but `src/data/catalog.json` stays unchanged until someone publishes. To publish:

1. `python -m scripts.catalog.images recover apply`. This rewrites `products[].image` for the decided products only.
2. `npm run validate:data`. It must report 0 errors.
3. `npm run ingest -- snapshot-images --yes --by <name>`. This writes an image-only version and moves the pointer; `imageOnlyProof` refuses any non-image change.
4. `npx tsx evals/v2/build-dev-open.ts`. Only the `datasetVersion` of each case changes.
5. Run the gates, then commit `src/data`, `datasets/` and `evals/v2/cases/dev-open.cases.jsonl` together.

To roll back: `npm run ingest -- rollback --to <previous version> --yes --by <name> --reason "<why>"`. Then rebuild dev-open.
