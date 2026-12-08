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
| S3 segment | `segment.py` | offer groups. Headline prices are anchors. Small labels attach to the nearest anchor only when it is clearly nearer than the runner-up. Name blocks pair with anchors by a directional layout cost, greedily one-to-one. A pairing is `unique` only when both sides' next-best alternatives are clearly worse. Since 1.4.0, those alternatives are searched up to `EXT_REACH`, past the pairing limit `NAME_LIMIT`, so a rival just outside the limit still breaks uniqueness. |
| S3b text rules | `rules.py` | flags from all printed text in and next to each tile (quantity conditions, from/unit/deposit markers, out-of-tile percent badges, unparsed price-like tokens) and the per-page price-token reconciliation (1.3.0) |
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
fields.<f>  {value, evidence:[{bbox, text, method, kind?, inference?}], agreement}
checks[]    {rule, pass, detail}
flags[]     e.g. price_association_ambiguous, loyalty_unclear, pack_ambiguous, label_conflict:REGULAR
association {cost, altCost, unique}
source      {catalogId, pdfSha256, pdfPageIndex, printedPageLabel, groupId, groupBbox, pageSize,
             sourceFile, pipelineVersion}   pageSize = {width, height} in PDF points (L3 ingest contract)
packshot / visionCrop   content hashes
review      reviewer decision metadata (after overrides)
```

There is no `confidence` key (removed in 1.3.0): a number that every verified field carried as 1.0 said nothing the state does not. State, checks and evidence are the whole statement.

Evidence with `kind: "inferred"` (1.3.0) marks a value the page does not print verbatim: a validity year that is not printed (only on the field whose year was inferred; `inference` says from what), and a derived loyalty `none`. These values still pass the same checks; the marker tells the reader they are not a quote.

`loyaltyRequired = "none"` is a derived negative fact: no loyalty, coupon or app label lies within the group's label radius. A POINTS badge with no loyalty text makes it `null` with the flag `loyalty_unclear`. This is because SPAR often prints the card mark only as artwork. Since 1.4.0, the page facts also record `glyphArt`. These are filled vector paths that look like a line of lettering (30 or more items, 5 to 14 pt high, at least twice as wide as high) and are not duplicated by a native span. A tile with glyph art within 20 pt cannot derive `none`, so it gets `needs_review / loyalty_undetermined`, because the lettering may be a SPAR plus mark that cannot be read without OCR.

## Publication-level rules (1.1.0)

These rules are generic. They depend only on printed text and layout, never on catalog ids, file names or publication names.

- **Validity provenance.**
  - `meta.py` collects validity statements from the cover and from footer lines. Each statement has its evidence and is stored in `run.json` → `catalogMeta.statements`, with the resolved window in `catalogMeta.resolution`.
  - Page-range rules ("Ponudba na straneh 2-3 velja do …") are mapped through printed page labels and stored in `catalogMeta.pageRules`.
  - Every record has a `validitySource` field: `catalog`, `page_rule` or `offer`.
  - When the cover and footer disagree, validFrom and validTo stay `null` and the record gets `validity_conflict`.
  - Several cover windows (1.4.1). A cover may print the catalog's own window next to a side campaign, for example "43/26 PONUDBA KATALOGA VELJA OD SREDE 21.10.2026" and "Zbiranje nalepk od 6. 10. do 3. 11. 2026".
    - A cover window counts as anchored when either of these holds:
      - The catalog footer starts on the same day, and also ends on the same day if the cover prints an end.
      - The window starts in the ISO week of the cover's catalog number `NN/YY`.
    - If exactly one window is anchored, it is the catalog window.
      - The other windows get scope `cover_promo`, with a note in `resolution.notes`.
      - Each of them also becomes a dated mention on its page, so tiles on that page still get `validity_scope_unclear`.
    - If no window or more than one window is anchored, the result stays `validity_conflict`.
    - The chosen window must still agree with the footer.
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

## Text rules (1.3.0, `rules.py`)

Validation could only see text the token grammars knew. A tile printing "2 za", "cene že od", "€/kg" or "+ kavcija 0,10 €" next to a single price could verify as a plain price. `rules.py` looks at all printed text in a group's region (lines inside the group box, the price row beside the headline price, the footnote line right under it) and only adds flags. Each flag blocks `verified`:

- `quantity_condition`: a count condition the record does not model (count + "za", "N+M", "pri/ob nakupu" followed by a count, "drugi … %", "N kos … za/samo"). "Pri nakupu v spletni trgovini" names no count and is not a condition.
- `from_price_unbound`: an "od" / "že od" marker on the price row or label line of a record that is not a `from_price`. A pack-size range ("od 300 g do 500 g") is not a from-marker unless "že od" is printed.
- `unit_price_headline`: a unit marker (€/kg, /kg, za kg, 100 g, /l, /kos) on the price row: the headline is a per-unit price.
- `unit_price_inconsistent`: a printed unit price differs from price ÷ pack by more than max(2 cents, 1.5 %).
- `deposit_present`: "kavcija", or "povratna embalaža" together with an amount, is printed with the price (a coupon footnote listing "povratna embalaža" among exclusions is not a deposit); `depositCents` is filled from it with its own evidence.
- `percent_unbound`: a percent badge bound to the price lies outside the tile while another offer lies near it; `discountPercent` stays null. A badge is attached to its own price (and bound) when it is within 30 pt of it and every other price is at least max(40 pt, 2.5 × that gap) away.
- `price_like_unparsed`: a price-like token (digits with € / EUR, or d,dd that is not a quantity; d,ddd and d,dd followed by a unit are quantities) in the region that no bound token used. A price-like token with no group nearby becomes its own `non_offer` record in `needs_review`, so it is never dropped.
- `regular_unproven` (C2): two prices side by side with no strike-through, `redna cena` label or single-tile evidence are not paired; both stay current prices.

**Page reconciliation.** Every visible price-like span on a page is either accounted (used by a token bound to a group, or a deposit amount) or not. `run.json → reconciliation` holds `perPage {priceLike, accounted, unaccounted}`, `warningPages`, `warningCount`, `priceLike` and `accounted`; each page with unaccounted spans is logged as a WARNING. An unaccounted span has also put the nearest group (or its own record) in review, so the warning is a pointer for the reviewer, not a lost offer.

**Brand (H3).** A descriptor segment before the pack size is a brand only when it is a known brand (the lexicon of brands in `src/data/catalog.json`, read-only) or the same words head the product name. A capitalised descriptor alone ("Brez kofeina", "Hladno stiskano") is not a brand.

**1.5.0 brand and pack.** (a) A strict-safe brand is also read from anywhere in the bold name as whole words (not only the first or last words), and from the first/last words of a short descriptor segment or two neighbouring segments ("Brda, Bjana"). (b) Brands that are only *soft-unsafe* (their own mentions outnumber foreign ones by at least 3:1, `_UNSAFE_RATIO`) are read from the bold name only, never from a descriptor, in `_SOFT_LEX`. Exactly one distinct brand must match, otherwise none. (c) A descriptor segment that is a size hint ("velikost 300-500 g", a `a-b unit` range) is not a sales pack and no longer sets `pack_ambiguous`. (d) A name line in the bottom page margin may extend an existing name block (descriptor lines were dropped before) but never opens or joins one as a bold line (`segment.name_blocks`).

**Brand from known brands (1.4.2).** When H3 finds no brand, a brand is taken from the **safe lexicon** only.

The safe lexicon is the dataset brands, folded (accents and punctuation removed, lower case), minus every brand whose words appear in the name or descriptor of a dataset product with a different brand. That removes, for example, Nutella (Ferrero), Ljubljanske mlekarne (Mu / SPAR) and Perutnina Ptuj (Natur Premium).

A safe brand counts when it is printed in one of three places:
- as the last words of the bold name ("TUNA RIO MARE");
- as the first words of the bold name ("PERSIL ZA PRANJE");
- as a whole descriptor segment ("…, Knorr, …").

Two guards apply:
- Exactly one distinct brand may be found, otherwise the brand stays empty.
- A descriptor brand is ignored when the name ends in a word that is the last word of another dataset brand ("PEČENICE ANTON" vs. "Mesar Anton").

The value is the dataset spelling ("Nestle" printed -> "Nestlé"). The evidence is the printed line. The variant is not changed.

## Validators (S6)

`price_present`, `price_positive`, `name_present`, `regular_above_price`, `discount_arithmetic` (printed % vs regular→price), `lowest30_above_regular`, `unit_price_inconsistent`, the 1.3.0 text-rule checks (`no_quantity_condition`, `no_from_marker`, `headline_not_unit_price`, `unit_price_consistent`, `no_deposit`, `percent_in_tile`, `all_prices_parsed`, `regular_price_evidenced`), `single_label_value`, `unique_association`, `unique_satellite`, `validity_present` / `validity_order` / `validity_inconsistent` / `validity_consistent` / `validity_scope_clear`, `loyalty_determined`, `price_unassigned`, `no_instruction_text`, `evidence_present`, `zero_price_template`, `duplicate`, `non_offer`. If any of them fails, the record cannot be verified.

## Vision

`--vision off` is the default. Records that need vision (prices drawn as artwork) become `needs_review / vision_required`. `cache-only` reads `<cache>/<cropSha256>.json` answers and never calls out. A cached answer can confirm a native value (agreement `both`) or fill a vision-only field, but a vision-only field is never auto-verified. `--vision on` raises `VisionRefused` (exit 2) unless `SPARKO_PAID_API=1` and `--budget-usd > 0` are set. Even then it refuses, because this build has no provider and no network code.

## Benchmark

`bench.py` matches records to gold placements by page and bbox overlap and reports recall (verified + needs_review), the auto-verified share, field accuracy, and **wrong prices among verified records**. Pages are split by `sha1("<catalogId>:<pageIndex>") % 3`: 0 is `check` (about 1/3, held back from tuning), anything else is `tune`. `all` is the union. Disagreements are classified in `classifications.json` as `extractor_error`, `gold_error` or `gold_omission`.
