# Known limits (pipeline 1.5.0; sections below measured on 1.4.2, 2026-12-08)

## 1.5.0: brand and pack

Brand recall is limited by (1) logo-only brands (no text on the page, about a third of gold brands on dev; needs vision) and (2) the lexicon, which is the brand set of `src/data/catalog.json`: a brand not in the curated data is never read. More curated products mean more brands. A last-descriptor-segment brand rule was tried and rejected (about 16 % precision). Pack is not inferred for groups without a printed size or with an implied "1 kos".

## 1.4.2: brand from known brands printed on the tile

The only change is in `parse.py` (`safe_lexicon`, `_lexicon_brand`; see DESIGN.md, "Brand"). Brand never affects state. Price, loyalty, validity and all checks are unchanged.

**Trigger.** QA re-scored set D on 1.4.1. Every stated brand was correct (15/15), but brand was empty on about 77 % of records where the catalog prints one. Brand was the only failure in 47 of the 56 records that were not all-critical-correct.

**Regression, all 3421 records (dev, A, B, C, D).** Records are identical to 1.4.1 except for `brand` and the version string: state, name, prices, loyalty and dates are unchanged.

| set (consumed) | verified | wrong price | brand correct / stated (1.4.1 -> 1.4.2) | brand wrong | all critical correct |
|---|---|---|---|---|---|
| dev | 493 | 0 | 128/137 -> 245/254 | 9 -> 9 (the same old sub-brand cases) | 486 -> 486 |
| A | 70 | 0 | missing 36/39 -> 32/39 | 0 | 27 -> 30 |
| B | 16 | 0 | missing 11/12 -> 10/12 | 0 | 4 -> 5 |
| C | 12 | 0 | missing 4/4 -> 4/4 | 0 | 7 |

The dev gain is partly circular, because the lexicon comes from the dev gold.

**Set D (own runs, not scored).** Verified records that carry a brand:
- 4326: 31 -> 47 of 179;
- 4426: 38 -> 69 of 211.

No 1.4.1 brand changed. Every new value was checked by hand against its printed evidence line (`logs/r2-142-d-brands.log`). One needs-review non-offer record (a 4426 legal footer) got "SPAR".

**Remaining risk.** The catalog may print the maker (for example "Nestlé,") where the gold expects a sub-brand. The dev gold uses the maker in that case (Nestlé for Nescafé and Kit Kat, Rauch for Cafemio).

**Not fixed: variant-word fragments.** In 4426, page 19, the price tile of "VINO TRAMINEC" splits off as its own group, "Polsladko", which is verified with the price. A rule that holds back one-word non-capital names would also demote dev "Sladko" (4826, matched to gold), so dev verified would drop by 1. It was left out under the no-drop rule.


## 1.4.1: catalog validity versus cover promotion windows

The only change is in `meta.py` `catalog_meta` (see DESIGN.md, "Several cover windows"). No other check changed.

**Trigger.** Set D is now CONSUMED; QA scored it once on 1.4.0. Its two SPAR weekly covers each print two windows:
- the catalog's open-ended start, "43/26 … VELJA OD SREDE 21.10.2026";
- a sticker campaign, "Zbiranje SPAR AS nalepk od 6. 10. do 3. 11. 2026".

1.4.0 called this a cover conflict and sent every record to review.

**Regression on the consumed sets (dev, A, B, C).** The 2534 records are identical to 1.4.0 apart from the version string:
- dev: 493/763 verified, 0 wrong prices, all critical fields correct on 486;
- A: 70 verified, 0 wrong, 27 all-critical-correct;
- B: 16 verified, 0 wrong, 4 all-critical-correct;
- C: 12 verified, 0 wrong, 7 all-critical-correct.

The online catalog 4826 still has a cover conflict: two windows both start in week 48, which is genuinely ambiguous.

**Set D (consumed), our own runs, all tiles rather than gold-matched.** These counts are not scored against gold.

| catalog | 1.4.0 verified / needs review / rejected | 1.4.1 verified / needs review / rejected |
|---|---|---|
| SPAR 4326 | 0 / 370 / 50 | 179 / 191 / 50 |
| SPAR 4426 | 0 / 384 / 51 | 211 / 173 / 51 |
| DESPAR Koper 1626 | 2 / 29 / 1 | 2 / 29 / 1 (unchanged; no cover conflict) |

**What still goes to review.**
- The 13 tiles on each SPAR cover go to review with `validity_scope_unclear`, because the campaign window is now a dated mention on that page.
- DESPAR `regular_unproven` is a layout limit of DESPAR and the online catalogs, not of the SPAR weekly catalogs:
  - The pill badge stacks the regular price, the percent and the promo price, for example 1,29 / −31 % / 0,89.
  - It has no strike-through and no "redna cena" label, so the pairing is not proven.
  - The cases: 13 of 32 tiles on 1626, 8 of 32 on 1926, and 2 of 7 on each online catalog. None on the SPAR, INTERSPAR, MEGA or seasonal catalogs.
  - Proving the pairing from the stacked percent and the arithmetic would loosen C2. It is left for a future change that needs its own evidence.

## 1.4.0 (sprint 7 recovery R2): what changed and what it measured

**Every set below is a CONSUMED regression set**: dev, plus held-out A, B and C, all scored before. None of these numbers is independent evidence. A fresh set (D) is scored once by QA on the frozen 1.4.0, and only that score says anything about unseen layouts. All runs used vision off, 0 calls, 0 USD.

### Changes (all generic: no catalog, page or publication special cases; none fills a field, each one only blocks or explains)

- **Fix A: far-rival association uniqueness (`segment.py`).** A name-to-price pairing was declared `unique` even when its runner-up price lay just past `NAME_LIMIT` (gap 122 vs limit 120). The uniqueness check now also looks at alternatives within the extended reach. This fixes the one wrong-verified price on set A.
- **Fix B: outlined-lettering loyalty blocker (`facts.py`, `meta.py`).**
  - Some catalogs draw "s SPAR plus kartico" as a single filled vector path (30+ items, 5 to 14 pt high, at least twice as wide as high).
  - The page facts now record such paths as `glyphArt`, except where a native span duplicates them.
  - A tile with glyph art within `GLYPH_REACH` (20 pt) cannot derive loyalty `none`. It goes to `needs_review / loyalty_undetermined`, and the reason names the box.
  - `GLYPH_MIN_H = 5` ignores hairline ornaments. Without it, 4 correct gold-scored dev tiles were demoted.
- **Review (see REVIEW.md):**
  - Every queue item and CSV row lists all of its blocking reasons (`reviewReasons` and the `reasons` column).
  - Rejected tiles go to a second sheet, `*-rejected.csv` (H5), together with unattached price text.
  - Reviewer decisions are anchored to page and box and survive regrouping (M1).
  - A reviewer `verified` that fails a hard check is demoted, never silently kept.

### Before (1.3.1, commit e281f00) and after (1.4.0)

| set | coverage | auto-verified | wrong-verified price | all critical fields correct, among verified |
|---|---|---|---|---|
| dev (4 catalogs, bench `--split all`) | 758/763 → 758/763 | 493/763 → 493/763 | 0/493 → 0/493 | 486/493 → 486/493 |
| A (mega, interspar, online-4426) | 147/149 → 147/149 | 79/149 → 70/149 | **1/79 → 0/70** | 27/79 → 27/70 |
| B (vino, igra, darila, online-4826) | 143/147 → 143/147 | 16/147 → 16/147 | 0/16 → 0/16 | 4/16 → 4/16 |
| C (vino, igra, darila) | 118/122 → 118/122 | 12/122 → 12/122 | 0/12 → 0/12 | 7/12 → 7/12 |

- On A, the 9 records that are no longer verified are exactly:
  - the wrong-price tile;
  - the 8 tiles with a wrong loyalty `none`.
- On A, no record with all critical fields correct was lost.
- On A, loyalty errors among verified went from 8/79 to 0/70.
- Field errors among verified records on A, B and C did not grow.
- **Disclosure (dev):** Fix B demotes 85 dev records that the gold does not score. They are mostly `percent_off_product` tiles that carry the vector SPAR plus mark and were verified as loyalty `none` in 1.3.1.
  - `verifiedWithoutGold` fell from 87 to 2.
  - Dev verified records fell from 580 to 495, and dev `needs_review` rose from 433 to 518.
  - Those 1.3.1 records were very probably wrong on loyalty, but gold cannot prove it.

### Still unreliable in 1.4.0

- **Set C: 1 verified loyalty error** (darila p011, gold `spar_plus`, extracted `none`). Neither the tile nor its neighbourhood prints a SPAR plus mark that the pipeline could read. A probe that grouped per-letter outlined paths caught the SPAR/INTERSPAR logo footer instead of a loyalty mark, so it was dropped. No precise generic fix is known.
- Names among verified: 7/493 wrong on dev, 0/70 on A, 2/16 on B, 1/12 on C. The variant or descriptor is missing from the name (for example a vintage year, or "Brut").
- Brand is almost never stated outside dev (1.4.2: A 32 of 39 missing, B 10 of 12, C 4 of 4):
  - A: 36 of 39;
  - B: 11 of 12;
  - C: 4 of 4.
- Pack is not stated on 91/423 dev records and 11/20 A records.
- Auto-verify remains low on the wine, toy and gift layouts:
  - B: 16/147;
  - C: 12/122;
  - the online tiles: 0.
- **Unattended publication stays disabled.** Every record goes through review.


## Held-out measurements of 1.2.0 to 1.3.1 (run by the coordinator, gold never shown to the implementers)

Two annotated held-out sets from four publications with layouts outside the dev bench (wine, toys, gifts, online). Gold was written by isolated annotators; the implementers saw only failure classes, never items. All runs: vision off, 0 USD.

| Set C (122 gold offers, 18 pages) | 1.2.0 | 1.3.0 | 1.3.1 |
|---|---|---|---|
| Independence | **independent, first scoring** | second scoring of the same set; changes came from code review and set B, not from set C items | third scoring; the 1.3.1 change came from set B only |
| Coverage, any state | 111/122 = 91.0 % | 118/122 = 96.7 % (95 % CI 91.9 to 98.7) | 118/122 = 96.7 % |
| Auto-verified | 12/122 | 12/122 = 9.8 % | 12/122 = 9.8 % |
| Wrong price among verified | 0/12 | 0/12 | 0/12 |
| Unsupported price among verified | 0/12 | 0/12 | 0/12 |
| All critical fields correct among verified | 7/12 | 7/12 | 7/12 |
| Verified priced record with no gold offer | 0 | 0 | 0 |

| Set B (147 gold offers, 19 pages; **not independent**: consumed at 1.1.0, then used to develop 1.2.0 to 1.3.1) | 1.1.0 (independent) | 1.2.0 | 1.3.0 | 1.3.1 |
|---|---|---|---|---|
| Coverage, any state | 97.3 % | 143/147 | 143/147 = 97.3 % | 143/147 = 97.3 % |
| Auto-verified | 60/140 | 15/147 | 15/147 | 16/147 |
| Wrong price among verified | 8/60 | 0/15 | 0/15 | 0/16 |
| All critical fields correct among verified | 13/60 | 6/15 | 4/15 | 4/16 |
| Verified priced record with no gold offer | n/a | 1 | 1 | 0 |

What these numbers say:
- **The price guarantee held on unseen layouts** in the one independent measurement (set C at 1.2.0: 0 wrong prices among 12 verified) and in every later re-scoring. The interval is wide: with 12 verified records the 95 % upper bound for the wrong-price rate is about 24 %.
- **The automation share on unseen layout families is about 10 %, not the 65 % of the dev bench.** On such publications nearly every offer goes to human review. The sprint targets (at least 98 % coverage, at least 99.5 % verified critical-field accuracy) are **not met** on held-out data: coverage is 96.7 %, and 5 of 12 verified records have a wrong or missing non-price critical field (name, brand, pack, one loyalty, one percent).
- Set C is no longer fresh after three scorings. A new publication family needs a new annotated sample before any claim about it.

## What 1.3.1 changes

Found on set B at 1.3.0: a cover validity banner ("PONUDBA KATALOGA VELJA" above "OD ... DO ...") was read as a product name and verified with a neighbouring price. The price was printed, the name was not a product.

- **Validity statements are publication furniture** (`meta.furniture_line_ids`). The text lines of every recorded validity statement, and a heading line directly above or on the same row that ends in the statement's lead word, are never a product name and never a category. The rule uses the recorded statements, not a word list of banners.
- **A section heading set in the same text line as a page-header validity statement keeps its words** (`meta.heading_residues`): the statement part is removed, and the rest is used as the category only when it is plain words with no digit.
- Effect on the eight catalogs: the banner record is gone, 4 junk `non_offer` records are gone, no category contains a validity date any more, and no state changed otherwise. Dev bench is identical to 1.3.0 (table below). On set B the one verified record without a gold offer is gone; the genuinely printed cover offer next to the banner now verifies with a correct price and a head-only name (counted as a name error).

## 1.1.0 set-B result (the last independent measurement)

Pipeline 1.1.0 was run blind on set B, a set of catalogs with layouts not seen during development. Results:

| Metric | 1.1.0 on set B |
|---|---|
| Coverage | 97.3 % |
| Auto-verified | 60/140 = 42.9 % |
| **Price correct among verified** | **52/60 = 86.7 %** (8 verified records had a wrong price) |
| Loyalty correct among verified | 35/60 |
| All critical fields correct among verified | 13/60 |

**On unseen layouts, 1.1.0's "verified" did not guarantee a correct price.** The 0 wrong verified prices on the dev bench (below) did not carry over to new layout families. Set B is now consumed. The independent measurement of 1.2.0 is set C, above.

The failures fell into four classes. 1.2.0 addresses each one:
- **A.** A price cluster was bound to the neighbouring product. This happened in editorial columns and in three-across rows read in the wrong direction.
- **B.** Loyalty "none" was asserted without proof. A floating "s SPAR plus kartico" bauble was not bound to any tile, or the SPAR plus mark existed only as artwork.
- **C.** A percent-only record was verified while an unclaimed price stood next to it.
- **D.** A tile with several current prices (variants), or an "od X" price, was verified as a single price.

## What 1.2.0 changes (all generic: no catalog, file or publication special cases)

The principle is that a record verifies only when the evidence excludes the alternatives. A record that fails a check is demoted to `needs_review` with a reason. It is never silently "fixed".

- **A. Association audit** (`segment.audit_association`).
  - After the greedy pairing, each page is re-paired under several reading-direction hypotheses. The hypotheses come from page evidence: text visibility, drawn separators and tile backgrounds.
  - Hypotheses run per connected component of candidate pairs.
  - A pairing is changed only when exactly one hypothesis leaves strictly fewer orphan names or prices than the greedy pairing.
  - If greedy and the joint assignment disagree, or a hypothesis tie leaves orphan names, the affected groups get `price_association_inconsistent` and cannot verify.
- **B. Loyalty "none" needs proof** (`meta._derived_none_blockers`). Under a `marked_only` programme, a derived `none` is allowed only if all three conditions hold. Otherwise the record is `loyalty_undetermined`.
  - (i) **Every loyalty label on the page is bound to a tile.** A loose "SPAR plus" label within 150 pt of an unmarked tile blocks `none` for every tile in its reach.
  - (ii) **The marks are machine-readable.** At least one short body text line (at most 45 characters) in the publication matches `SPAR plus`. If the marks exist only as artwork, every derived `none` is blocked.
  - (iii) **The tile structure does not contradict it.** On a page where no tile carries a text mark, a tile printed as a discount (regular price, current price and percent) is blocked, because such tiles are typically card offers.
    - **Deviation:** (iii) was narrowed to pages with no marked tile. Applied to every discount tile, it would have demoted most correct dev records. This is a judgment call.
- **C. Percent-only next to an unclaimed price.** A `percent_off*` record cannot verify when a competing price anchor nearby is not claimed by any group. It gets `price_unassigned`.
- **D. Several current prices or "od X".**
  - A tile whose neighbourhood holds a second current-price anchor of similar size, close enough to compete, gets `multi_price_tile` and goes to review.
  - "od 2,49" is tokenized as a `from_price` and is never a plain verified price.

### What "verified" guarantees in 1.2.0, and what it does not

- **Guaranteed by construction (a record that fails any of these checks is not verified):**
  - The price was not contested by an alternative reading direction, a second current price or an unclaimed price anchor.
  - Loyalty "none" rests on machine-readable, fully bound marks.
  - Validity comes from a recorded statement.
- **Not guaranteed:**
  - Field correctness on layouts the audit does not model. If greedy pairing and every hypothesis agree on the same wrong pairing, nothing detects it.
  - Brand and pack, which are heuristics.
  - Loyalty marks that are artwork only. These now go to review instead of being guessed, but they are not read.
- **Measured independently once** (set C, top of this file): 0 wrong prices among 12 verified records. The sample is small; 1.1.0 looked as good on dev as 1.2.0 does and still had 8 wrong verified prices on set B.

## What 1.3.0 changes (independent review findings)

An independent code review found ways a 1.2.0 record could verify with an unsupported or wrongly associated value. 1.3.0 adds structural text rules (`rules.py`, see DESIGN.md) and closes the review/override gaps. Every new rule only adds a blocking flag or a review reason; none fills a field.

- **Conditions the record does not model now block `verified`:** count conditions ("2 za", "N+M", "pri nakupu 3 kosov"), unbound "od"/"že od" markers, per-unit headline prices ("€/kg", "100 g" on the price row), a printed unit price inconsistent with price ÷ pack, deposits, percent badges outside the tile, price-like text no token used, and two side-by-side prices with no regular-price evidence (`regular_unproven`).
- **Page reconciliation:** every visible price-like span is accounted for or logged as a WARNING in `run.json → reconciliation`, and its nearest group (or its own `non_offer` record) is in review. No price-like text is silently dropped.
- **Brand** is set only from a known brand or a descriptor that heads the name (H3).
- **Inferred values** (a derived `none`, a catalog-window validity) carry `kind:"inferred"` evidence that states the rule instead of quoting text (M5). Evidence objects no longer carry a `confidence` key.
- **Subset runs** (`--pages`) write `complete:false` with `pagesRequested`/`pagesTotal`; a corrupt `overrides.jsonl` makes the rerun exit 2 instead of being skipped (M1); review export neutralises spreadsheet formulas, import requires `--by`, rejects duplicates, is all-or-nothing and re-validates against the hard checks.

### What the 1.3.0 rules still demote conservatively (on dev)

These are kept in review on purpose, because the text does state something the record does not model:
- **Unit-price labels** ("cena za 100 g", "redna cena za kg") on the price row: 17 dev records (11 spar-4926, 5 specialitete, 1 spar-4826) verified in 1.2.0 now go to `unit_price_headline`. Some of them are probably correct per-pack prices with a unit label beside them; the rule cannot tell from text.
- **Percent badges far from their price** (specialitete): 10 records go to `percent_unbound`. A badge closer than 30 pt to its own price, with every other price at least max(40 pt, 2.5× that gap) away, is bound.
- **Side-by-side prices** without a strike-through or label (DESPAR, C2): 8 records go to `multi_price_tile` / `regular_unproven`.
- **"4 + 2 kos", "1+1"**: 3 records go to `quantity_condition`, and 1 tile printing "cena za 2 kose 0,99" goes to `price_like_unparsed`.
- **Loyalty-threshold lines** ("OB NAKUPU NAD 20 EUR") give `price_like_unparsed` on the nearest tile (none of these was verified in 1.2.0).

Text that states no condition is not flagged: pack-size ranges ("od 300 g do 500 g"), 3-decimal quantities ("2,475 kg"), and coupon footnotes listing "povratna embalaža" among exclusions or "Pri nakupu v spletni trgovini …".

## 1.3.0 dev bench (4 dev catalogs, same gold and denominators)

| Metric | 1.2.0 | 1.3.0 |
|---|---|---|
| Recall (verified + needs_review) | 758/763 = 99.3 % | 758/763 = 99.3 % |
| Auto-verified | 532/763 = 69.7 % | **493/763 = 64.6 %** (tune 352/528, check 141/235) |
| Wrong prices among verified | 0 | **0** |
| priceCents correct (verified) | 532/532 | 493/493 |
| regularPriceCents | 483/483 | 445/445 |
| discountPercent | 478/478 | 440/440 |
| loyaltyRequired | 532/532 | 493/493 |
| name | 525/532 (98.7 %) | 486/493 (98.6 %) |
| validFrom / validTo | 532/532 | 493/493 |
| All critical fields correct (verified) | 525/532 = 98.7 % | 486/493 = 98.6 % |
| Brand | 145/167 (86.8 %) | 128/137 (93.4 %) |
| Pack | 356/451 (78.9 %) | 331/423 (78.3 %) |
| Unclassified disagreements | 0 | 0 |
| Reconciliation warnings (pages with unaccounted price-like text) | n/a | 8 (spar-4826 3, spar-4926 4, specialitete 1, despar 0) |

Of the records verified in 1.2.0, 39 are demoted in 1.3.0, each with a reason: 17 `unit_price_headline`, 10 `percent_unbound`, 8 `multi_price_tile`, 3 `quantity_condition`, 1 `price_like_unparsed`. The 7 verified records with a wrong critical field are name errors, as in 1.2.0.

| 1.3.0 run | verified | needs_review | rejected |
|---|---|---|---|
| spar-4826 | 277 | 138 | 45 |
| spar-4926 | 255 | 191 | 51 |
| specialitete | 43 | 79 | 28 |
| despar | 5 | 25 | 2 |

The dev numbers show 1.3.0 is not worse on prices and is stricter; they say nothing about unseen layouts. Determinism was not re-measured for 1.3.0. The 1.3.1 dev bench is identical to the 1.3.0 column in every row; state counts differ only by one removed junk `non_offer` record in specialitete (rejected 28 to 27).

## 1.2.0 dev bench (4 dev catalogs, same gold and denominators)

| Metric | 1.1.0 | 1.2.0 |
|---|---|---|
| Recall (verified + needs_review) | 758/763 = 99.3 % | 758/763 = 99.3 % |
| Auto-verified | 556/763 = 72.9 % | **532/763 = 69.7 %** (tune 372/528, check 160/235) |
| Wrong prices among verified | 0 | **0** |
| priceCents correct (verified) | 556/556 | 532/532 |
| regularPriceCents | 493/493 | 483/483 |
| discountPercent | 488/488 | 478/478 |
| loyaltyRequired | 555/556 | 532/532 |
| name | 548/556 | 525/532 (98.7 %) |
| validFrom / validTo | 556/556 | 532/532 |
| All critical fields correct (verified) | 547/556 = 98.4 % | 525/532 = 98.7 % |
| Brand | 148/170 (87 %) | 145/167 (86.8 %) |
| Pack | 371/469 (79 %) | 356/451 (78.9 %) |
| Unclassified disagreements | 0 | 0 |

Of the records verified in 1.1.0, 31 are demoted in 1.2.0, and every one is demoted with a reason:
- **21 `loyalty_undetermined`:**
  - 11 on specialitete, where the "s SPAR plus" labels are not bound to a tile;
  - 9 on DESPAR, where the publication has no text loyalty mark;
  - 1 on spar-4826 p28.
- **9 `price_association_inconsistent`.**
- **1 `multi_price_tile`.**

Verified records with any wrong critical field went from 9 to 7. All 7 are name errors.

| 1.2.0 run | verified | needs_review | rejected |
|---|---|---|---|
| spar-4826 | 281 | 131 | 47 |
| spar-4926 | 267 | 176 | 52 |
| specialitete | 58 | 64 | 28 |
| despar | 13 | 9 | 2 |

**Determinism.** spar-4926 gives the same recordsSha256 (`8a846253…f`) on all three runs: the bench run, a full rerun, and `--pages 1-10` followed by `--resume`.

## 1.0.2 held-out result (set A, consumed)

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

These PDFs are now consumed. They became dev inputs for 1.1.0, so **no number measured on them after 1.0.2 is an independent result**. Set B was the next independent test (see above). It is now consumed as well.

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

## Re-runs on set A (NOT independent: these PDFs were used to develop 1.1.0 and 1.2.0)

Counts are verified / needs_review / rejected.

| PDF | 1.1.0 | 1.2.0 | Main 1.2.0 review reasons |
|---|---|---|---|
| MEGA SPAR 0826 | 31 / 50 / 3 | 29 / 52 / 2 | association_ambiguous 27, price_not_found 13, price_unassigned 5, association_inconsistent 4 |
| INTERSPAR 1526 | 55 / 28 / 4 | 55 / 27 / 4 | association_ambiguous 9, price_unassigned 9, validity_scope_unclear 3, association_inconsistent 2 |
| SPAR online 4426 | 0 / 6 / 0 | 0 / 6 / 0 | |

There is no gold for these PDFs, so no accuracy is claimed for them.
- **MEGA.** Every verified record has validitySource `catalog` (window 28. 10.–10. 11.). The loyalty programme reads as `marked_only`.
- **INTERSPAR.** 52 verified records take a `page_rule` (pages 3–7 until 3. 11.), and the rest take the catalog window.

## What still goes to review, and why

- **Association ambiguity** (28 on MEGA at 1.1.0, 27 at 1.2.0). In dense grids, under shared headings and in side-by-side price columns, there are two pairings of nearly equal cost. The pipeline refuses to pick between them.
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
- **New in 1.2.0:**
  - `price_association_inconsistent`: the audit found a competing reading direction;
  - `multi_price_tile`: a tile has several current prices;
  - `loyalty_undetermined`: a derived `none` was blocked by B (i), (ii) or (iii).
- **New in 1.3.0:** `regular_unproven`, `quantity_condition`, `from_price_unbound`, `unit_price_headline`, `unit_price_inconsistent`, `deposit_present`, `percent_unbound`, `price_like_unparsed` (see REVIEW.md).

  A reviewer settles each of these from the page.

## Field-level limits

- **Brand.** Since 1.3.0, brand is set only when the descriptor before the pack size is a known brand (the brand lexicon of `src/data/catalog.json`) or heads the product name; a capitalised descriptor alone is not a brand. A brand missing from the lexicon stays null. Brand is never used for state.
- **Pack.** Pack is null when several sizes are printed (`pack_ambiguous`) or when the size is only in the artwork. It is never guessed.
- **Loyalty "none".** This is a derived negative fact. It requires:
  - that the publication does not state "all prices need SPAR plus" (1.1.0);
  - that the marks are machine-readable, and every loyalty label is bound to a tile (1.2.0);
  - that the tile structure does not contradict it, in the narrowed form described above (1.2.0).

  A card mark drawn purely as artwork is not read. Since 1.2.0, a publication with only artwork marks gives `loyalty_undetermined` instead of a guessed `none`.
- **Prices drawn as artwork.** These give `vision_required`. Vision is disabled (0 USD).
- **Typed promotions** (percent-off ranges, coupons, multibuy, from-prices). These are emitted, but gold rarely contains them, so their accuracy is not benchmarked.

## Process limits

- The tuning split was used to develop rules. The check split was looked at only to classify disagreements, so check-split numbers are mildly optimistic.
- The 1.1.0 fixes were developed while looking at the 3 set-A PDFs. When measured on set B, 1.1.0 verified prices at 86.7 % precision.
- The 1.2.0 fixes were developed using the set-B failure classes, described at class level only (the set-B PDFs were not opened), together with dev, set A and synthetic fixtures (`tests/catalog/test_layout_round.py`).
- The 1.3.0 rules were developed from the independent review findings, dev catalogs and synthetic layouts (`tests/catalog/test_review_round.py`); no held-out PDF was opened.
- **1.2.0 and 1.3.0 have no independent measurement.** Their result on unseen layouts is unknown until a fresh held-out set is run.

## Product images (S7, assets v2; see images.md)

- **The ≥95 % visual-standard target is not met.** Measured: 491/763 products passed both reviewers.
- **Remaining defects**, as flagged by at least one reviewer:
  - coloured_background 143
  - neighbour_contamination 72
  - excess_empty_space 56
  - cut_off 27
  - price_badge 21
- **Render and photo items can keep scenery.** About 92 products have a source that is a render or a photo with background (render kind: 92 items, of which 54 are needs_review). For these the source is a lifestyle photo, not a packshot. Example: the bananas in 4826.
- **Segmentation was not adopted.** GrabCut was tested on bananas: it left table residue, and the product was still cropped by the photo frame. It is not reliable enough to publish.
- **Review limits.** Visual review was done by two model reviewers per product at contact-sheet scale (tile about 200 px). A lead spot-check of one sheet agreed on 23/24 tiles. The one miss was a partial neighbour on Neutrogena (4926 p10) that reviewers called acceptable. Expect a small residual miss rate among acceptable_source images.
- **Shared images.** Grouped variants share one image; for example Philips IPL BRI977 and BRI973 show the same picture.
