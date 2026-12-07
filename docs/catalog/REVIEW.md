# Review queue

Every `needs_review` record goes to `review/queue.jsonl` with a `question` that says what to check. Reviewers decide; the pipeline never guesses.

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
| `instruction_text` | text near the offer reads like an instruction (untrusted) | verify the record by hand |

## Overrides

`overrides.jsonl` has one JSON object per line:

```
{"pdfSha256": "...", "groupId": "p012-g03", "field": "priceCents" | ... | "state", "value": ..., "by": "...", "at": "...", "note": "..."}
```

- Every override is validated: unknown groupId, pdfSha256 mismatch, or a wrong type or range means the line is rejected and listed in `errors`, and the command exits 2.
- A corrected field gets evidence `{bbox: null, text: <value>, method: "reviewer"}`. A `state` override sets `stateReason = reviewer_<state>`.
- The last override wins per (pdfSha256, groupId, field). The merged file is stored in `<runDir>/overrides.jsonl` and **re-applied on every rerun**. If a new PDF has a different sha, its overrides do not apply.
