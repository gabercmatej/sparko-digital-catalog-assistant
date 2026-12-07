# Known limits (pipeline 1.1.0, measured 2026-12-07)

## 1.0.2 held-out result (the last independent measurement)

Pipeline 1.0.2 was run once on 3 held-out PDFs (MEGA SPAR 0826, INTERSPAR 1526, SPAR online 4426): 17 pages, 213 records (94 verified, 101 needs_review, 18 rejected), scored against 149 gold units (134 priced).

| Metric | 1.0.2 held-out |
|---|---|
| Coverage | 98.0 % |
| Not rejected | 92.6 % |
| Auto-verified | 92/149 = 66.7 % (target 85 %) |
| Prices correct among verified | 100 % |
| **All critical fields correct among verified** | **26 %** |

What failed:
- **validTo wrong on 39/92 verified.** 34 MEGA records took an in-page line on p7 and 5 INTERSPAR records took an in-page line on the cover. validitySource was not recorded.
- **Loyalty wrong on 38/92.** On MEGA `percent_off_product` records, loyalty was `None` where the publication says every price needs SPAR plus.
- **27 MEGA `percent_off_product` records had no priceCents** although a price was printed.
- **Brand and pack were weak.** Brand was stated on 8/54 records; pack was correct on 11/24.
- **The review queue was mostly association.** It held 37 `name_missing` and 48 `price_association_ambiguous`.
- **8 units matched only a `non_offer` record, and 3 were missed** (all MEGA).

These PDFs are now consumed. They became dev inputs for 1.1.0, so **no number measured on them after 1.0.2 is an independent result**. The next independent test is set B, which has not been opened.

## What 1.1.0 changes (all generic: no catalog, file or publication special cases)

- **F1 validity with provenance.**
  - The catalog window comes from cover and footer statements. Each statement is recorded in `run.json` `catalogMeta.statements` with its evidence.
  - Page-range rules such as "Ponudba na straneh 2-3 velja do …" become `pageRules`.
  - Every record carries `validitySource` = `catalog` / `page_rule` / `offer`.
  - When cover and footer disagree, the window is `null` and the record gets `needs_review / validity_conflict`.
  - A different date window printed next to a tile gives `validity_scope_unclear`. Examples are a day-specific line ("PETEK 27. IN SOBOTA 28. NOVEMBER") or another window ("velja do 30. 4. 2027").
- **F2 publication loyalty programme.**
  - Footer and body statements set `catalogMeta.loyaltyProgramme`. Footer statements are small, wide lines near the bottom ("Vse cene … veljajo samo ob predložitvi SPAR plus kartice"); body statements look like "Promocija velja za imetnike SPAR plus kartice".
  - The programme is `all_prices` → `spar_plus` everywhere, with the statement as evidence.
  - `marked_only` → per-offer marks decide, and unmarked records get a derived `none`.
  - `unclear` → records with a mark but no rule become `loyalty_undetermined`.
- **F3 unassigned prices.**
  - A printed amount span that no token used (a stray "2,49 €") sets `price_unassigned` on the group, and the record cannot be verified.
  - A giant percent badge whose group has no price stays `percent_off_product` in review (`satellite_ambiguous`). It is no longer verified without a price.

## 1.1.0 dev bench (4 dev catalogs, same gold and denominators as 1.0.2)

Gold is `src/data/catalog.json`, and disagreements are classified in `classifications.json` (0 unclassified).

| Metric | tune | check | all |
|---|---|---|---|
| Recall (verified + needs_review) | 527/528 | 231/235 | 758/763 = 99.3 % |
| Auto-verified | 383/528 = 72.5 % | 173/235 = 73.6 % | 556/763 = **72.9 %** |
| Wrong prices among verified | 0 | 0 | **0** |
| All critical fields correct (verified) | | | 547/556 = 98.4 % |
| validFrom / validTo correct | | | 556/556 / 556/556 |
| loyaltyRequired correct | | | 555/556 |
| name correct | | | 548/556 |
| Brand | | | 148/170 (87 %) |
| Pack | | | 371/469 (79 %) |

The auto-verified share fell from 74.8 % (1.0.2, 571/763) to 72.9 %. All 15 records lost went to the new `validity_scope_unclear`, where a tile carries a date window of its own. This is intended: the record is not verified when it is uncertain which window applies. No price regression was found.

## Re-runs on the consumed PDFs (NOT independent: these PDFs were used to develop 1.1.0)

| PDF | verified | needs_review | rejected |
|---|---|---|---|
| MEGA SPAR 0826 | 31 | 50 | 3 |
| INTERSPAR 1526 | 55 | 28 | 4 |
| SPAR online 4426 | 0 | 6 | 0 |

There is no gold for these PDFs, so no accuracy is claimed for them.
- **MEGA.** Every verified record has validitySource `catalog` (window 28. 10.–10. 11.). The loyalty programme reads as `marked_only`.
- **INTERSPAR.** 52 verified records take a `page_rule` (pages 3–7 until 3. 11.), and the rest take the catalog window.

## What still goes to review, and why

- **Association ambiguity** (138 on dev; 28 on MEGA). In dense grids, under shared headings and in side-by-side price columns, there are two pairings of nearly equal cost. The pipeline refuses to pick between them.
- **MEGA-style panels, not solved.**
  - Names printed far from their price (about 270 pt away, in another panel) stay `name_missing`.
  - Electronics spec fragments (GB, cm, UHD, LED) produce `price_not_found` groups.
  - Small multi-size price lists (crates) are not tokenized.
  - Panel-containment association, meaning pairing inside a drawn panel, could fix part of this. It was not attempted in 1.1.0, to avoid regressions on dev.
  - The 3 offers that 1.0.2 missed on MEGA cannot be identified without gold.
- **SPAR online style.** These are small unpriced tiles with names in the artwork, so they give `promo_unpriced` / `name_missing` and 0 records are verified.
- **validity_scope_unclear** (15 on dev). These are day-specific or other-window lines near a tile. A reviewer decides which window applies.
- **loyalty_unclear** (10). A points badge is printed, but the SPAR plus mark is artwork only.
- **satellite_ambiguous / label_conflict / arithmetic / price_unassigned.** These include genuine catalog print inconsistencies.

## Field-level limits

- **Brand.** This is a heuristic: the capitalised segment right before the pack size. Brand is never used for state. Treat it as low-confidence.
- **Pack.** Pack is null when several sizes are printed (`pack_ambiguous`) or when the size is only in the artwork. It is never guessed.
- **Loyalty "none".** This is a derived negative fact. With the 1.1.0 programme it also requires the publication not to state "all prices need SPAR plus". A card mark drawn purely as artwork, with no text, is still missed.
- **Prices drawn as artwork.** These give `vision_required`. Vision is disabled (0 USD).
- **Typed promotions** (percent-off ranges, coupons, multibuy, from-prices). These are emitted, but gold rarely contains them, so their accuracy is not benchmarked.

## Process limits

- The tuning split was used to develop rules. The check split was looked at only to classify disagreements, so check-split numbers are mildly optimistic.
- The 1.1.0 fixes were developed while looking at the 3 consumed PDFs. 1.1.0 has **no independent measurement yet**. Set B is the next independent test.
