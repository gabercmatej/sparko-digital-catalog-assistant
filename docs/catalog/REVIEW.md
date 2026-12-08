# Review queue

Every `needs_review` record goes to `review/queue.jsonl` with a `question` that says what to check and (1.4.0) `reviewReasons`, the list of every specific reason the tile is not verified: each failed check with its detail (`rule: detail`), then each flag whose detail no check already gives. The list is never empty for an unverified tile. Reviewers decide; the pipeline never guesses.

| stateReason (1.4.0) | Meaning | Reviewer action |
|---|---|---|
| `reviewer_decision_fails_checks` | an earlier reviewer `verified` no longer passes the hard checks after a re-run (values changed) | check the offer again |

## Reasons and what to do

| stateReason | Meaning | Reviewer action |
|---|---|---|
| `price_association_ambiguous` | two names or prices are about equally close; the pairing is not unique | open the page and confirm or correct the name for this price |
| `satellite_ambiguous` | a label (redna cena, %, SPAR plus) sits between two prices | confirm which offer the label belongs to |
| `name_missing` | the price has no name block (artwork name, or a stray price) | type the name, or reject it if it is not an offer |
| `loyalty_unclear` | a points badge is printed but no card text; the SPAR plus mark may be artwork | check for the card logo and set `loyaltyRequired` |
| `label_conflict` | two different values for one label type | pick the right one |
| `regular_not_above_price` / `lowest30_above_regular` / `discount_arithmetic` / `unit_price_inconsistent` | printed numbers contradict each other | correct the misread value, or confirm that the print is like that |
| `vision_required` | the price is drawn as artwork, not text | read the price from the page image |
| `validity_missing` / `validity_inconsistent` | no or conflicting validity text | set the validity or reject |
| `validity_conflict` | the cover and footer (or two page statements) print different windows; validFrom/validTo are left `null` | pick the window that applies |
| `validity_scope_unclear` | a different date line is printed near the offer (a day-only offer, or another period) | decide whether it applies to this offer and set the dates |
| `loyalty_undetermined` | the offer has a card mark, but the publication's loyalty rule is unclear (or the reverse) | check whether the SPAR plus card is required |
| `price_unassigned` | a printed price in the offer's area was not used by any offer | say which price belongs to the product |
| `price_not_found` / `promo_unpriced` | a name or promotion with no price (electronics spec fragments, unpriced tiles) | add the price, or reject it if it is not an offer |
| `satellite_ambiguous` on `percent_off_product` | a giant % badge with no price in its group | confirm the product and the price, or keep it as a percent-only promotion |
| `regular_unproven` | two prices are side by side, but nothing proves one is the regular price | say which is current and which regular, or split into two offers |
| `quantity_condition` | a quantity condition is printed ("2 za", "pri nakupu 3 kosov", "1+1") | state what must be bought for this price, or reject |
| `from_price_unbound` | an "od" / "že od" marker is printed at the price | decide whether it is a from-price and which products it covers |
| `unit_price_headline` | the headline carries a unit marker (€/kg, 100 g, /kos) | set the pack price, or reject if only a unit price is printed |
| `deposit_present` | a deposit is printed with the price | confirm the price and `depositCents` |
| `percent_unbound` | a percent badge outside this tile may belong to a neighbour | set `discountPercent` only if it belongs here |
| `price_like_unparsed` | a printed amount (e.g. a whole-euro "10 €" or a small "0,99 €") was not read as any price | type the price and name, or reject |
| `instruction_text` | text near the offer reads like an instruction (untrusted) | verify the record by hand |

## Export and import (1.3.0)

```
python -m scripts.catalog.extract review <runDir> --export review.csv
python -m scripts.catalog.extract review <runDir> --from-csv review.csv --by <name> [--at <ISO>] [--out overrides.jsonl]
python -m scripts.catalog.extract review <runDir> --apply overrides.jsonl --by <name> [--at <ISO>]
```

- **Formula cells are neutralised.** A cell that starts with `=`, `+`, `-`, `@`, tab or carriage return is written with a leading `'`, so a spreadsheet does not run PDF text as a formula. The import strips that one `'` again.
- **`--by` is required** for `--from-csv` and `--apply` (exit 2 without it). `at` must be an ISO date or datetime; it defaults to now (UTC). Lines that carry their own `by`/`at` keep them; an `at` that is not ISO is an error.
- **Duplicates are errors.** Two decisions for the same (pdfSha256, groupId, field) in one CSV or one overrides file are rejected, not resolved silently. Across files, the later file still wins.
- **All or nothing.** If any line has an error, nothing is applied and nothing is written ("nothing applied (all-or-nothing)"); the command exits 2 with the list of errors.
- **A reviewer's `verified` is re-validated.** After the corrections are applied, a group whose final state is `verified` is checked again against the hard checks (`is_offer`, `price_present`, `price_positive`, `name_present`, `regular_above_price`, `discount_arithmetic`, `discount_range`, `lowest30_le_regular`, `validity_order`, `validity_present`, `evidence_present`, `promo_value_present`, `unit_price_consistent`). A failure is an error, so a reviewer cannot verify a record whose printed numbers contradict each other without correcting them.

- **Reasons column (1.4.0).** The review sheet has a `reasons` column after `failed_checks`: the same list as `reviewReasons`, joined with ` | `.
- **Rejected sheet (1.4.0, H5).** `--export review.csv` also writes `review-rejected.csv` (same columns). It lists every `rejected` record (page text with its text, duplicates with the group they repeat, inconsistent values), the ones with price-like text first, and one row per price-like token that the page reconciliation could not attach to any record (`kind = unattached_price_text`, empty `groupId`). Nothing the pipeline drops is hidden from the reviewer. A decision on an unattached row is an import error (exit 2): a missed offer is reported, not typed into the sheet. Page text (`non_offer`) cannot be verified in the sheet either; the `is_offer` hard check refuses it.

## Overrides

`overrides.jsonl` has one JSON object per line:

```
{"pdfSha256": "...", "groupId": "p012-g03", "field": "priceCents" | ... | "state", "value": ..., "by": "...", "at": "...", "note": "..."}
```

- Every override is validated: unknown groupId, pdfSha256 mismatch, or a wrong type or range means the line is rejected and listed in `errors`, and the command exits 2.
- A corrected field gets evidence `{text: <value>, method: "reviewer"}`. No `confidence` key is written. A `state` override sets `stateReason = reviewer_<state>`.
- **Anchors (1.4.0, M1).** `--apply` stores with each accepted decision an `anchor`: the tile's `pdfPageIndex` and `groupBbox` (rounded to 0.1 pt) at decision time. On every rerun (and on every later `--apply`) a decision is mapped to its tile:
  - the same groupId whose box overlaps the anchor (IoU >= 0.8): applied;
  - otherwise the one tile on the same page and PDF whose box overlaps the anchor (IoU >= 0.8, and no second tile does): applied and listed as `relocated` (a new version may number tiles differently);
  - otherwise: **orphaned**, not applied, listed with its reason. It is never applied to whatever tile now has its groupId.
  - Lines without an anchor (before 1.4.0) apply by groupId and pdfSha256 as before and are counted as `unanchored`.
  - Two decisions for the same tile and field after relocation: the later `at` wins and the other is listed as orphaned (`superseded`).
  - A reviewer `verified` that fails a hard check after the rerun is demoted to `needs_review` with `reviewer_decision_fails_checks` (never verified on old evidence).
  - `run.json` has `overrides: {applied, relocated[], orphaned[], invalid[], unanchored, demoted[]}` (next to `overridesApplied`), and the run logs a WARNING when anything is orphaned, invalid or demoted. `overrides.jsonl` is never rewritten by a run, so an orphaned decision is still there to re-apply by hand.
- The last override wins per (pdfSha256, groupId, field). The merged file is stored in `<runDir>/overrides.jsonl` and **re-applied on every rerun**. If that file cannot be read (corrupt JSON), the rerun fails with exit 2 and writes no `run.json`, so reviewer decisions are never dropped silently (M1). If a new PDF has a different sha, its overrides do not apply.
