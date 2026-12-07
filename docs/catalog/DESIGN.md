# Catalog extraction pipeline: design

The pipeline lives in `scripts/catalog/extract/` (Python 3.12 + PyMuPDF; stdlib otherwise). It turns a SPAR catalog PDF into one record per printed offer. Every value in a record carries evidence, and a record's state is set by deterministic rules.

## Principles

1. **Never invent.** A field that is not printed is `null` with no evidence. Values come from printed text (`native_text`) or are computed from printed values (`derived`, which cites what it was computed from).
2. **State comes from rules.** `verified` / `needs_review` / `rejected` are set only by the validators in `validate.py` and by how unique the layout association is. No confidence is self-reported by a model.
3. **When in doubt, review.** An ambiguous price-to-name association, conflicting labels, a failed arithmetic check, a loyalty mark that may be artwork, or a missing name or validity all give `needs_review`. A wrong verified price is worse than a lower auto-verify rate.
4. **Nothing printed is dropped.** Every headline price becomes a record. Non-priced promotions are emitted with their own `kind`.
5. **PDF text is untrusted data.** It is matched by closed regular grammars and is never executed or followed. Lines that read like instructions raise `instruction_text`, which sends the record to review.
6. **Determinism.** The same PDF, pipeline version and options give byte-identical `records.jsonl` (sorted keys, stable ordering, rounded coordinates, content-hashed crops).

## Stages

| Stage | Module | Output |
|---|---|---|
| S0 intake | `facts.py` | pdfSha256, page count, sizes |
| S1 facts | `facts.py` | spans (font, size, colour, direction, opacity), lines, filled rects, image boxes, in PDF points with a top-left origin, rounded to 0.1 |
| meta | `meta.py` | catalog validity window, per-page validity rules ("strani 20–21 veljajo do…"), printed page labels and headings, each with evidence |
| S2 tokens | `tokens.py` | typed tokens: PRICE (euro + raised cents), REGULAR (`redna cena`), PC (lowest 30-day), PERCENT, LOYALTY (SPAR plus), COUPON, APP, POINTS, UNIT, MULTI_*, FROM, RANGE, STORE, INSTR |
| S3 segment | `segment.py` | offer groups. Headline prices are anchors. Small labels attach to the nearest anchor only when it is clearly nearer than the runner-up. Name blocks pair with anchors by a directional layout cost, greedily one-to-one. A pairing is `unique` only when both sides' next-best alternatives are clearly worse. |
| S4 parse | `parse.py` | fields with evidence: name, brand, variant, pack, prices, discount, loyalty, multibuy, conditions, origin, quality marks |
| S5 vision | `vision.py` | crop-hash cache interface; the provider is disabled (see below) |
| packshot | `packshot.py` | largest nearby image rendered as a clip; PNG stored once as `crops/<sha256>.png` |
| S6 validate | `validate.py` | checks[] and state + stateReason |
| driver | `run.py` | per-page resume files, `records.jsonl`, `review/queue.jsonl`, `run.json`, re-applied reviewer overrides |

## Record (`sparko.extract.record/1`)

```
kind        priced_offer | from_price | percent_off_range | coupon | multibuy | non_offer
state       verified | needs_review | rejected
stateReason first failing rule (null when verified)
fields.<f>  {value, evidence:[{bbox, text, method}], confidence, agreement}
checks[]    {rule, pass, detail}
flags[]     e.g. price_association_ambiguous, loyalty_unclear, pack_ambiguous, label_conflict:REGULAR
association {cost, altCost, unique}
source      {catalogId, pdfSha256, pdfPageIndex, printedPageLabel, groupId, groupBbox, pageSize,
             sourceFile, pipelineVersion}   pageSize = {width, height} in PDF points (L3 ingest contract)
packshot / visionCrop   content hashes
review      reviewer decision metadata (after overrides)
```

`loyaltyRequired = "none"` is a derived negative fact: no loyalty, coupon or app label lies within the group's label radius. A POINTS badge with no loyalty text makes it `null` with the flag `loyalty_unclear`. This is because SPAR often prints the card mark only as artwork.

## Publication-level rules (1.1.0)

These rules are generic. They depend only on printed text and layout, never on catalog ids, file names or publication names.

- **Validity provenance.**
  - `meta.py` collects validity statements from the cover and from footer lines. Each statement has its evidence and is stored in `run.json` → `catalogMeta.statements`, with the resolved window in `catalogMeta.resolution`.
  - Page-range rules ("Ponudba na straneh 2-3 velja do …") are mapped through printed page labels and stored in `catalogMeta.pageRules`.
  - Every record has a `validitySource` field: `catalog`, `page_rule` or `offer`.
  - When the cover and footer disagree, validFrom and validTo stay `null` and the record gets `validity_conflict`.
  - When a date window of its own is printed near a tile (a day-specific line or another period), the record gets `validity_scope_unclear`.
- **Loyalty programme.**
  - Wide, small footer lines (y ≥ 0.85H, size ≤ 7, width ≥ 0.30W) and body statements ("… za imetnike SPAR plus kartice") are classified, with evidence, into `catalogMeta.loyaltyProgramme`.
  - `all_prices` means every offer is `spar_plus`, with the statement as evidence.
  - `marked_only` means per-offer marks decide, and unmarked offers are a derived `none`.
  - `not_mentioned` means the per-offer marks decide.
  - `unclear` means offers whose mark has no publication rule get `loyalty_undetermined`.
- **Unassigned price tokens.**
  - A printed amount span (`^amount €?$`) in a group's area that no token consumed adds the flag `price_unassigned`, and the record goes to review.
  - A giant percent badge in a group that has no price is `percent_off_product` in review (`satellite_ambiguous`). It is never verified without a price.

## Validators (S6)

`price_present`, `price_positive`, `name_present`, `regular_above_price`, `discount_arithmetic` (printed % vs regular→price), `lowest30_above_regular`, `unit_price_inconsistent`, `single_label_value`, `unique_association`, `unique_satellite`, `validity_present` / `validity_order` / `validity_inconsistent` / `validity_consistent` / `validity_scope_clear`, `loyalty_determined`, `price_unassigned`, `no_instruction_text`, `evidence_present`, `zero_price_template`, `duplicate`, `non_offer`. If any of them fails, the record cannot be verified.

## Vision

`--vision off` is the default. Records that need vision (prices drawn as artwork) become `needs_review / vision_required`. `cache-only` reads `<cache>/<cropSha256>.json` answers and never calls out. A cached answer can confirm a native value (agreement `both`) or fill a vision-only field, but a vision-only field is never auto-verified. `--vision on` raises `VisionRefused` (exit 2) unless `SPARKO_PAID_API=1` and `--budget-usd > 0` are set. Even then it refuses, because this build has no provider and no network code.

## Benchmark

`bench.py` matches records to gold placements by page and bbox overlap and reports recall (verified + needs_review), the auto-verified share, field accuracy, and **wrong prices among verified records**. Pages are split by `sha1("<catalogId>:<pageIndex>") % 3`: 0 is `check` (about 1/3, held back from tuning), anything else is `tune`. `all` is the union. Disagreements are classified in `classifications.json` as `extractor_error`, `gold_error` or `gold_omission`.
