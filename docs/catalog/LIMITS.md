# Known limits (pipeline 1.0.0, measured 2026-12-07)

Measured on 4 dev catalogs (spar-4826, spar-4926, specialitete-2026, despar-koper-1926) against `src/data/catalog.json`, with disagreements classified. Held-out catalogs were never opened.

| Metric (split all) | Value |
|---|---|
| Recall (verified + needs_review) | 758/763 = 99.3 % |
| Auto-verified | 571/763 = **74.8 %**, below the 85 % target |
| Wrong prices among verified | **0** |
| Name / loyalty accuracy (verified) | 563/571 / 569/571 |
| Brand accuracy | 87.2 % (check split 75.6 %) |
| Pack filled | 383/484 (misses are null, not wrong) |

## What still goes to review, and why

- **Association ambiguity (139 of 192 review items).** Dense grids, shared headings ("Izbrani izdelki…") and side-by-side price columns often give two name/price pairings of nearly equal layout cost. The pipeline refuses to pick. A better layout model (column detection, card-border rectangles) would cut this load; vision would cut it further.
- **name_missing (19).** The name is part of the artwork, or the price belongs to a banner.
- **loyalty_unclear (10).** A points badge is printed but the SPAR plus mark is only artwork. Text alone cannot tell, so these records need vision or a reviewer.
- **satellite_ambiguous / label_conflict / arithmetic (19).** These include genuine catalog print inconsistencies.

## Field-level limits

- **Brand.** This is a heuristic: the capitalised segment right before the pack size. It confuses producer with sub-brand or variant when both are printed, and misses brands printed inside the name. Brand is never used for state, and a wrong brand does not block verification. Treat it as low-confidence.
- **Pack.** This is null whenever several sizes are printed (`pack_ambiguous`), or when the size is only in the artwork or in the name. It is never guessed.
- **Loyalty "none"** is a derived negative fact from text alone (confidence 0.9). A card mark drawn purely as artwork with no points badge would be missed, because there is no text signal for it. This is the main residual risk for verified records.
- **Prices drawn as artwork** give `vision_required`. Vision is disabled in this build (0 USD), so these stay in review.
- **Validity.** Page-level validity rules are parsed from closed patterns. An unusual wording leaves the catalog-level window in place and is flagged when inconsistent.
- **Typed promotions** (percent-off ranges, coupons, multibuy, from-prices) are emitted, but gold rarely contains them, so they show as `gold_omission` in the bench and their accuracy is not benchmarked.

## Process limits

- The tuning split was used to develop the rules. The check split was looked at only to classify disagreements (and once for page 17 of 4926 and group p034-g07 while debugging). That makes check-split numbers mildly optimistic.
- The 98 % recall and 0-wrong-price results come from 4 catalogs of one retailer's 2026 layout. A new template family (for example a new INTERSPAR or MEGA layout) may change association quality. The held-out run is the real test.
