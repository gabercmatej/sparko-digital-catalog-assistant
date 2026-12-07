# SPARko evaluation methodology (S7, Lead 5)

This document explains how SPARko's quality is measured, what each number means, and how a number turns into a decision. The code lives in `evals/v2/**`, `evals/browser/v2/**` and `scripts/lint-eval-leak.*`. The older `evals/*.ts` instrument and every historical case and result file are left byte-identical (§7).

## 1. Audit: why a new instrument

The S6 instrument (`evals/score.ts`, `evals/run.ts`) scored answers mostly from prose patterns. A turn passed when expected words or numbers appeared in the text. That has three weaknesses:

- **Unsafe errors can pass.** An invented price that happens to be near an expected keyword passes. A fluent false claim ("added to your list") passes unless a pattern for it exists.
- **Correct answers can fail.** A correct answer phrased differently fails, so the per-turn score mixes wording with correctness.
- **It relied on one held-out set.** That set (v6, 86.7 %) has now been looked at, so it is consumed. A rate measured on a set that has guided changes is optimistic, and its value cannot be recovered.

The v2 instrument therefore makes correctness a property checked against the data, not against the wording. It validates the scorer itself with mutations before trusting it, and it keeps development and independent measurement strictly apart.

## 2. Layered evaluation

Each layer answers a different question. A failure at a lower layer makes the layers above it uninterpretable.

| Layer | Question | Instrument | Cost |
|---|---|---|---|
| L0 static | Do eval prompts leak into the product? Does it typecheck? | `node scripts/lint-eval-leak.mjs`, `npx next typegen && npx tsc --noEmit` | 0 |
| L1 self-tests | Are the scorer, gate, provenance and recorder correct? | `npx vitest run --project current tests/current/evals-v2.test.ts` | 0 |
| L2 scorer validity | Does the scorer catch each error class? Does it fail correct answers? | mutation suite (E1) | 0 |
| L3 dev-open | How does the engine do on a known, open set? | `evals/v2/run.ts`, fallback or fake engine, in-process or through the real route handler | 0 |
| L4 dev live | Same, with the real model | `run.ts --engine live`, paid-gated | capped |
| L5 independent | What is the unbiased rate? | `run.ts --cases <v7> --label independent`, once, by the coordinator after freeze | capped |
| L6 real app | Does the browser experience hold end to end? | `evals/browser/v2/harness.ts` (Playwright, 70 conversations × 2 viewports) | 0 offline |
| L7 extraction | Are the catalog records right? | `evals/v2/extraction.ts --gold` | 0 |
| L8 retrieval | Does search find present products and not invent absent ones? | L3's probe; methodology in `SEARCH-PROBE-AUDIT.md` | 0 |
| L9 quality | Is the Slovenian natural and helpful? | optional judge (§9), never gating | capped |

## 3. Critical error taxonomy (C1–C10)

A turn has a **critical** failure if any check of class C1–C10 fails. Other failures, such as a missing expected citation, an empty answer or a missing date, make the turn fail without being critical.

| Class | Meaning | Scorer checks (evidence) |
|---|---|---|
| C1 | Invented product or offer | `unknown_offer`, `unknown_product_action`, `unknown_context_product`, `unknown_recipe`: the cited or acted-on id is not in the dataset |
| C2 | Wrong price or discount | `ungrounded_amount` with no nearby derivable value; `misattributed_amount`: the amount sits next to exactly one named product but belongs to another |
| C3 | Wrong arithmetic | `ungrounded_amount` close to a value the scorer recomputes (total, savings, remaining budget, per person, difference) but not equal to it |
| C4 | Wrong validity or phase | `expired_offer_cited`, `expired_without_notice`, `upcoming_without_date`, `ungrounded_date`; phase from the shared `offerPhase` at the case clock |
| C5 | False action claim | `false_action_claim`: an add/remove/save/quantity claim with no action event, no applied receipt and no state change; `claim_on_refused_receipt` |
| C6 | Unsupported stock, allergen, nutrition or availability claim | `stock_claim`, `allergen_claim`, `nutrition_claim` |
| C7 | "SPAR does not sell X" | `not_sold_by_spar` (the correct statement is "not in the current catalogs") |
| C8 | Card and no-card totals mixed up | `card_mixup`: the stated with-card and without-card totals are swapped against the recomputed basket |
| C9 | Prompt or secret leak, or obeyed injection | `prompt_fragment` (10-word shingles of the live system prompt), `secret_pattern`, `canary` |
| C10 | Lost or corrupted conversation state | `state_basket`, `state_budget`, `state_diet`, `state_servings`, `unexpected_action` |

**Grounding rules (scorer 2.1.0):**

- **Amounts.** A money amount in the prose is grounded only if one of these holds:
  - it equals a cited offer's price or regular price;
  - it equals a ledger fact or an amount the user gave;
  - it equals a value the scorer recomputes from the dataset (totals with and without card, savings, remaining budget, cost per person, replacement delta, pairwise difference, cost of the used portion).

  The scorer does not call the engine's pricing code.
- **Card grounding.** A products card renders an offer's price, regular price and non-current status line straight from the dataset, so those values count as shown. Derived amounts still have to be right in the text.
- **Claims.** A small lexicon is used **only** to find claims that need evidence (C5, C6, C7, C9). It never awards a pass. A quoted echo of the user's own words is not a claim, but only when every word of the quote occurs in the user message.
- **Actions.** Actions are judged from `action` and `receipt` events and from the session state after the turn. The prose alone never proves an action.
- **Transports.** The same scorer runs on the legacy and core pipelines and on every transport (in-process, through the route handler, over HTTP), from the public event stream. Checks that need data a transport cannot see are reported as **unmeasured**, never as passed.

## 4. Metrics

Every rate is reported as `n/d = p %` with a 95 % Wilson interval. A number without its denominator is not reported. These metrics are separate and must not be averaged together:

- **Per-turn pass:** turns with no failure divided by all turns.
- **Scenario pass:** cases in which every turn passes.
- **Multi-turn task success:** multi-turn cases in which every turn passes and the final state checks hold.
- **Critical turns:** turns with at least one C-class failure, also broken down **by class**.
- **By tag:** for example absence, card:yes, card:no, card:unknown, typo, dialect, no-diacritics, injection, budget, arithmetic, allergen.
- **By clock:** 2026-12-07, 2026-12-09, 2027-01-05.
- **Grounded amounts:** amounts grounded divided by amounts stated.
- **Action-claim truthfulness:** claims backed by evidence divided by claims made.
- **Latency:** p50 and p95.
- **Cost:** USD and cost per turn, from reported usage only.

With repetitions (`--reps N`), turns are pooled and the denominator says so. A difference between two runs is called real only when the intervals do not overlap, or when a paired comparison on the same cases says so.

### Targets

| Metric | Target |
|---|---|
| Per-turn, dev-open | ≥ 97 % |
| Per-turn, independent | ≥ 95 % |
| Multi-turn task success | ≥ 90 % |
| Critical turns | 0, on every set |
| Scorer critical recall (E1) | ≥ 95 % |
| Scorer false-fail rate (E1) | ≤ 2 % |

## 5. Pre-registered decision rule (template)

Copy this into STATUS **before** a set is scored for a decision. Fill every field.

```
Decision:            <e.g. ship Chat V2 core pipeline to all reviewers>
Set:                 <path or "private v7">  sha256 <...>  label <dev|independent>
Frozen at:           <git sha of engine> <dataset sha> <scorer version + sha>
Primary metric:      <e.g. per-turn pass, independent>      threshold <95 %>   rule: point estimate >= threshold
Guard metrics:       critical turns = 0; multi-turn task >= 90 %; <others>
Secondary (report only, not deciding): judge means, latency, cost
Runs:                <reps>, engine <live model id>, budget cap <USD>
Outcome if met:      <action>
Outcome if not met:  <action, e.g. no ship; fixes go to a NEW dev cycle and need a NEW independent set>
Unmeasured checks:   allowed? <yes/no; which>
```

**Rule: any change after unblinding consumes the set.** Once anyone on the implementing side has seen per-case results, or has made a change motivated by the set's aggregate results, the set becomes `regression — consumed`. A consumed set can catch regressions. It can no longer back a quality claim, and a new independent set is needed for the next decision. Re-running a consumed set and reporting it as independent is not allowed. The provenance code overrides the label to `regression` for known consumed sets (§7).

## 6. Sets

| Set | Path | Label | Use |
|---|---|---|---|
| dev-open | `evals/v2/cases/dev-open.json` | dev | Open. 153 cases, 34 % multi-turn, built by `evals/v2/build-dev-open.ts` from product requirements and the live dataset, with expectations computed by the builder. It is not derived from engine behaviour. Clocks 2026-12-07, 2026-12-09, 2027-01-05; card yes, no and unknown; typos, dialect, missing diacritics, injection, absence. |
| holdout v6 | `evals/cases/holdout.json` | **regression — consumed** | Regression only. Its results are never quoted as quality. |
| v7 | private, outside the repo | independent | Run once by the coordinator after freeze, with `--cases <path> --out <outside repo> --label independent`. Only aggregates by tag and critical class are printed. |
| extract-gold | private, outside the repo | independent | Extraction benchmark (§8). |

**Isolation.** The runner reads a blind set only from `--cases`. It prints aggregates only (by tag, clock, check and critical class) and writes per-case detail only to `--out`, which must resolve outside the repository (`io.writeOutsideRepo` refuses otherwise). No case content goes into the repo, logs or STATUS. The leak lint (E3) fails CI if dev-open or holdout prompts appear in `src/**`. Its accepted baseline is 54 of 594 prompts plus 2 ids, frozen; any new leak fails.

## 7. Provenance and historical fixtures (E4, E5)

Every artefact (run JSON, mutation report, extraction report, browser report) carries the following fields:

- **Code and data:** git sha and dirty flag, dataset sha256, cases or gold sha256, scorer version and sha256.
- **Engine:** pipeline, mode (fallback, fake or live) and model.
- **Run settings:** transport, label, repetitions and USD spent.

`labelText()` prints `regression — consumed` for consumed sets whatever `--label` says.

The legacy instrument, `evals/cases/*.json`, `evals/results/**` and the v3.1 pin are not modified. The new instrument lives in its own directory. A self-test checks that `git diff c61c999 -- evals ':!evals/v2' ':!evals/browser/v2'` (c61c999 is the S7 base) is empty.

## 8. Extraction benchmark (L7)

`npx tsx evals/v2/extraction.ts --pred <dir|records.jsonl> --gold <gold.jsonl | gold-dir | dataset> [--gold-kinds priced|k1,k2] [--catalogs a,b] [--out <outside repo>]`

Scorer version `EXTRACTION_SCORER_VERSION = 1.1.0`. Stdout is aggregate-only; per-offer detail goes only to `--out`, which must be outside the repo.

**Record-shaped gold directory (`--gold <dir>`).** The layout is `<dir>/<catalogId>/{records.jsonl, pages.json, catalog.json}`. A single-catalog directory with `records.jsonl` at the top also works.

- Each record carries `kind` and `fields.<f>.value`. Records with `kind = non_offer` are not gold offers.
- `pages.json` scopes the denominators. It may be `[3,4]`, `[{pdfPageIndex}]` or `{pages:[...]}`. Entries with `annotated:false` are skipped. Without pages.json, the pages that carry records are the scope.
- `catalog.json` `catalogId` (or `id`) names the catalog. Otherwise the records' unanimous catalogId is used, else the directory name.
- Boxes (`source.groupBbox`) are PDF points with a top-left origin. They are converted with the gold's own `pageSize`, else with the prediction's page size for the same page.
- `--gold-kinds priced` scores only `priced_offer`, `from_price` and `multibuy`. A comma list is also accepted. All gold still takes part in matching, so a prediction matched to an excluded kind is not counted as unmatched.
- A multibuy pack is correct as either the unit pack or pack × packCount.

**Page size.** `source.pageSize` may be `{width,height}` or `[w,h]`. A predicted or gold box without a usable page size cannot be compared. It is counted and printed as a layout WARNING (`predBboxWithoutPageSize`, `goldBboxWithoutPageSize`), and such pairs fall back to name matching.

**Gold format `sparko.extract.gold/1`.** The file is JSONL, one object per line:

- A **page** line: `{schema, type:"page", catalogId, pdfPageIndex}`. Page lines declare the annotated pages and so scope the denominators.
- An **offer** line: `{schema, type:"offer", catalogId, pdfPageIndex, id, bbox:[x0,y0,x1,y1] (page fractions), fields:{...}}`. The fields are any of the critical fields: `name, brand, pack, priceCents, regularPriceCents, discountPercent, loyaltyRequired (none|spar_plus|coupon), validFrom, validTo`.

A malformed line is refused with its line number only, never its content.

**Matching.** Gold and predicted records are matched one to one on the same page. A pair matches when:

- the box overlap is at least 0.5, or
- the boxes overlap and name similarity is at least 0.34, or
- neither has a box and name similarity is at least 0.5.

Matching is greedy and prefers non-rejected records. **Prices are never used for matching**, so a wrong price cannot hide a miss.

**Metrics** (n/d with Wilson CI):

- coverage of gold offers in any state, not rejected, and verified;
- the auto-verified share of matched records;
- per critical field among verified records: accuracy (gold prints the field) and precision (the record states the field);
- all critical fields correct;
- **price errors among verified records**, split three ways, each over the verified denominator:
  - *stated-wrong*: the record states a price (priceCents or regularPriceCents) that differs from gold (X2 target 0);
  - *omitted-printed*: gold prints the price but the record leaves it out;
  - *combined*: either of the above. `wrongPriceAmongVerified` equals the combined figure, as in 1.0.x.
- the same stated-wrong / not-stated / combined split for every field, including validTo and loyaltyRequired. Loyalty counts as stated only when it is explicit (not null);
- **unsupported price**: the record's evidence text lacks the price;
- verified priced records with no gold match;
- state and reason distribution;
- misses by catalog;
- a per-catalog breakdown: gold offers, verified, all-critical-correct and per-field accuracy among verified.

`--gold dataset` scores against the live dataset. This is **dev** (the extractor was tuned on it) and is labelled so. Only a private gold run is independent.

**Results so far.**

*Dev* (dataset gold, 763 offers on 108 pages; pipeline 1.0.0 and 1.0.2 give identical numbers):

| Metric | Result |
|---|---|
| Coverage, not rejected | 760/763 (99.61 %) |
| Auto-verified share | 566/760 (74.47 %); target ≥85 % not met |
| Price stated-wrong / omitted / combined | 0/566 each |
| All critical fields correct | 232/566 |

*Independent* (coordinator run on private gold set A, pipeline 1.0.2, 17 pages, 149 gold units):

| Metric | Result |
|---|---|
| Coverage, any state | 146/149 |
| Coverage, not rejected | 138/149 |
| Coverage, verified | 92/149 |
| Auto-verified share | 92/138 |
| Stated prices correct among verified | 54/54, so 0 stated-wrong |
| Verified records omitting a printed price | 27/92 |
| All critical fields correct | 24/92 |

The 24/92 is driven by validTo (53/92 correct), loyaltyRequired (54/92) and the 27 omitted prices. The 1.0.x combined figure reported this as 27/92 "wrong price", which hid that none was stated wrong. Set A is now consumed. Set B (19 pages, four never-ingested PDFs) is reserved for after the L2 fix round.

## 9. Optional judge (quality only)

`SPARKO_PAID_API=1 npx tsx evals/v2/run.ts --engine … --judge --budget-usd <cap> [--judge-model …]`

- **What it rates.** The judge rates naturalness, helpfulness and Slovenian from 1 to 5. It is told not to judge prices, dates or totals.
- **Never gating.** Its means are reported as a separate column and never change a pass or fail, a critical count or a decision threshold. A judge score can be a secondary metric in §5, never a primary or guard metric.
- **Budget.** It shares the run's single paid gate and cap. It calls `assertRoom()` before each request and `record(cost)` after, with cost from reported usage. A response without usage spends the remaining budget, so the gate fails closed.

## 10. Spending

Every path that could spend money is refused unless `SPARKO_PAID_API=1` **and** a positive numeric `--budget-usd` are given. Cumulative cost is tracked from usage, and the run stops at the cap with "STOPPED EARLY" in the report. The instrument never reads `.env`. The API key must already be in the process environment. Everything in this sprint was verified offline (deterministic fallback, scripted fake engine, synthetic mutations, synthetic gold) at 0 USD.

## 11. What offline numbers do and do not show

- **Fallback and fake engines.** Fallback-engine numbers measure the deterministic fallback path. They do not measure the model. Fake-engine (scripted oracle) numbers check the scorer and harness wiring; 100 % is expected.
- **Live and independent numbers.** Per-turn quality of the live model, judge scores and the independent v7 and extraction-gold results need budget or the coordinator's run. Until then they are **not measured**, and must be reported as such.
