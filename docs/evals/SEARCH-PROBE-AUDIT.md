# Search probe methodology audit (Lead 5, S7)

Audited 2026-12-07, read-only, on `sprint7/product` at 6c59e7b. I changed no files in that branch.

## What the gate requires

The master plan gate is a frozen probe of at least 150 queries. It requires:

- recall@5 ≥ 90 %;
- absent-product false positives ≤ 10 %;
- no expired row ranked above a current one;
- at least 40 queries written by someone who was not exposed to the lexicons.

## What exists today

1. **The frozen probe the gate requires does not exist yet.** STATUS-lead3 lists "P5 search audit + probe" as the next item. The gate cannot be evaluated until the probe exists.
2. **`tests/unit/v2-search-probes.cases.ts`** (75 probes, added in 0f6ebb0 on 2026-12-03) is a useful regression net, but it is not a benchmark:
   - **Authors:** the probes were written by the same people who wrote the lexicons and stems they test.
   - **Relevance:** it is a regex predicate over product names. That regex uses the same fold and stem conventions as the search code, so a normaliser bug can make a probe and the search agree while both are wrong (circularity).
   - **Dates:** `asOf` is 2026-10-23 or 2026-10-29. That is stale against the live dataset (catalogs 4826, 4926, Specialitete 2026 and DESPAR 1926), so it does not test current/expired ordering on today's rows.
   - **Absence:** there are no absent-product probes, so false positives are not measured at all.
   - **Metric:** the metric is the mean per-query recall@10, normalised by min(10, |relevant|). It has no counts and no confidence interval, and k = 10 where the gate says 5.
   - **Floors:** the `BASELINE` floors equal the measured values on the same set they were tuned on (a ratchet). They detect regressions; they do not show quality.
3. **`v2-probes-r2.test.ts`** has per-class `FLOORS`. These have the same tuned-on-the-test-set problem.
4. **The R3 review §(c)** ran a 64-query smoke probe written by the reviewer. Its results:
   - 3 of 6 absent queries gave a false positive (toaletni papir, puranji zrezek, med).
   - An expired row ranked #1 for several queries.

   The reviewer correctly called it "a smoke probe, not a benchmark". With 6 absent queries the 95 % Wilson interval on 3/6 is 19–81 %, so it cannot support or reject a ≤ 10 % target.

## Recommendations (methodology, not engine behaviour)

1. **Freeze before tuning.**
   - Write the probe file and record its sha256 in STATUS before any lexicon or ranking change is measured against it.
   - Any edit after the first scored run makes it a dev set. The rule is: any change after unblinding consumes the set.
2. **Split the probe.**
   - A dev part, which L3 may look at and tune on.
   - A held-out part, at least 40 queries, written by someone unexposed to the lexicons, for example the annotator or me. Only aggregates are reported to L3.
   - The gate is read on the held-out part.
3. **Judge relevance by ids, not regex.**
   - Each present query lists the relevant `productId`s or `offerId`s, chosen by a person browsing the dataset at a pinned dataset sha.
   - Relevance must not be decided by a predicate built on the search normaliser.
4. **Use enough absent queries.**
   - Use at least 30 queries for products SPAR does not carry in the current catalogs, or that are not on offer. Some should be near misses: a close lexical neighbour exists.
   - At n = 30, an observed 0/30 gives a Wilson upper bound of about 11 %. Ten queries cannot show ≤ 10 %.
5. **Report counts, not means.** Report n/d with a 95 % Wilson CI for each of these:
   - present queries with at least one relevant hit in the top 5;
   - absent queries with any hit above the "confident" threshold the chat uses;
   - queries where an expired row ranks above a current row for the probe's clock.

   Report these by query kind (category, lexical, exact, constraint, broad, typo/dialect/no-diacritics).
6. **Pin the clocks to the live window.** Use at least 2026-12-07, 2026-12-09 and 2027-01-05, matching the chat dev-open set, so that phase ordering is exercised on current, upcoming and expired rows.
7. **Floors.** Set any CI floor from the held-out result minus a margin, never from the tuned set. Keep the existing ratchet tests as regression tests only, and label them as such.

The extraction and chat evaluations already follow these rules. See `docs/evals/METHODOLOGY.md` §3 for the frozen-set and decision-rule template, which applies to the probe unchanged.

## R2 confidence audit (review findings H6 / H7 / L1 / L2)

`tests/current/search-confidence-audit.test.ts` generates queries from the data: every knowledge sub-type lemma as a bare query, plus `<kind> brez X` for alkohola / laktoze / glutena / sladkorja. It counts confident rows that are not the named kind, or that have no printed free-from evidence.

| Measure | Before | After |
|---|---|---|
| Kind, false-confident | 274/1014 = 27.0 % | 29/743 = 3.9 % [2.7–5.5] |
| "brez X", false-confident | 49/64 = 76.6 % | 0/21 = 0.0 % [0.0–15.5] |
| Probe recall@5 / hit@1 | 1.0 / 0.913 | 1.0 / 0.922 |
| Absent probes, confident and unflagged | 0/87 | 0/87 |

Caveats:
- The judge is not fully independent. Its genus-word and plain-department criteria mirror the ranker's H7 rules.
- The remaining kind false-confidents are mostly judge noise: coordination ("šampon ali balzam"), knowledge head tokens ("posoda"), "žar" / "meso" as genus words, and two pre-existing cases ("kolač" → cola via the diminutive base "kola"; "pečenice" → pečena bedra).
- The thresholds (kind ≤ 6 %, brez ≤ 5 %) are regression ratchets measured on the tuned data, not held-out floors.
