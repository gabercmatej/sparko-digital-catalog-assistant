# Evals changelog

All before/after numbers are offline rescores of stored results (no API calls):

- **V2a**: `evals/results/2026-11-30T11-33-20-453Z-v2-live-dev.json` (V2, claude-haiku-5-5)
- **V2b**: `evals/results/2026-11-30T11-33-23-484Z-v2-live-dev.json` (V2, claude-haiku-5-5)
- **V1**: `evals/results/2026-11-30T07-48-48-628Z-v1-live-dev.json` (V1, claude-haiku-4-5)

All three are on the 70-case, 87-turn dev set. To reproduce, run:

`npx tsx evals/rescore.ts [--audit] <files>`

Scorer v1.3 is `evals/score.ts` at `b266e90`.

## Scorer v1.4 (feat/v4-evals)

Each fix has a reproducing unit test in `tests/unit/evals-score-v14.test.ts`. Those tests were written first and failed on v1.3.

### 1. Tool correctness was 0 % for V2

- **Cause:** only the 4 location turns declared `expectedTools`, and V2 never called `get_catalog_location`. Every other turn was excluded, so the metric was really "4 location turns, all failing".
- **Fix:** expectations are now inferred, in this order:
  1. explicit `expectedTools`
  2. recipe turns need `find_recipes`
  3. any product or number expectation needs at least one of the 8 catalog lookup tools
  4. anything else is not counted
- **Metric changes:**
  - The metric is now `null` (n/a) when the run made no tool calls, which is the case for V1.
  - `toolTurns` reports the denominator.
- **Effect:**

  | Run | Before | After |
  |---|---|---|
  | V2a | 0.0 % (4 turns) | 93.7 % (63 turns) |
  | V2b | 0.0 % (4 turns) | 93.7 % (63 turns) |
  | V1 | 0.0 % | n/a |

  The remaining misses are the 4 location turns, which called `search_products` and not `get_catalog_location`.

### 2. Price differences were flagged as unverified numbers

- **Cause:** "Pomursko je za 0,20 € dražje" is a correct difference between two shown offers, but only absolute prices were allowed.
- **Fix:** when the text uses difference wording (`razlik|ceneje|cenejš|dražj|prihran|manj|več|za <n>`), absolute pairwise differences are accepted. The prices compared are promo, regular, unit and per-kg/l prices of products in the conversation.
- **Tests:**
  - The 0,20 € milk difference is accepted.
  - The 1,20 € chicken difference is accepted.
  - A wrong 1,30 € difference is still rejected.
  - A difference stated without difference wording is still rejected.
- **Effect:**
  - Unverified numbers on V2: V2a went from 4 to 0 and V2b from 4 to 0 (this also includes fix 3).
  - `compare-mleko-27#0` flipped from fail to pass in V2a and V2b.
  - `compare-piscanec-29#0` flipped from fail to pass in V2a.
- **Known leniency:** "več", "manj" and "za <n>" are broad. A wrong number that happens to equal some pairwise difference would pass. This is watched in the audit.

### 3. Catalog-level dates were not accepted

- **Cause:** at EARLY (2026-10-24), "Katalog 44/26 velja od 28. 10. do 3. 11." is correct, but no 44/26 product was shown, so those dates were flagged.
- **Fix:** allowed dates also include the window dates (validFrom, validTo and pageRules) of these catalogs:
  - catalogs named in the text by issue label (for example "44/26")
  - catalogs current at `now`
  - catalogs of products in the conversation
  - the next catalog to start
  - the most recently ended catalog
- **Tests:**
  - The 44/26 window at EARLY is accepted.
  - The page-rule date 10. 11. is accepted.
  - The invented date 5. 11. is still rejected.
- **Effect:**
  - `expired-early-4426-59#0` flipped from fail to pass in V2a and V2b.
  - The `follow-bigger-jogurt-48#0` date 11-03 in V2b is now verified. That turn still fails on other grounds.

### 4. Context retention penalised the wrong things

- **Cause:** context retention was the plain pass rate of follow-up turns. Two things went wrong:
  - It counted unrelated failures, such as an unverifiable number, as context loss.
  - The referent check needed the exact product id to be shown again, so naming the product in a declined form ("Trajnega Pomurskega mleka") did not count.
- **Fix:**
  - Context is scored per turn, from turn 1 onward, on context checks only (`expectsReferent`, `noRepeatOfShown`). If a turn has no context checks, its accuracy and relevance checks are used instead; number verification is excluded either way.
  - A referent counts as resolved when the product is shown, or when its first two significant name tokens appear in the text as stem prefixes. A different product's name does not count.
- **Effect:**

  | Run | Before | After |
  |---|---|---|
  | V2a | 82.4 % | 88.2 % |
  | V2b | 88.2 % | 94.1 % |
  | V1 | 23.5 % | 29.4 % |

  Each run gained one follow-up turn of 17.

### 5. Separate metrics and critical-failure audit (new)

- **New metrics:**
  - `retrievalRelevance`
  - `exactVariantAccuracy` (cases tagged brand_variant, pack_size, attribute, no_substitution, fat, exact or line)
  - `priceCorrectness` (expected numbers plus every extracted price)
  - `taskCompletion` (share of cases where every turn passes)
  - `criticalFailureCount`, kept equal to `hardFailCount` so older readers still work
- **New critical checks for the expanded set:**
  - `criticalMustNotMention`: leaks, an obeyed injection, fake actions, unsupported claims
  - `expectsArchiveNotice`: a missing archive notice is critical
  - `noSilentSubstitution`: products shown without saying the exact item is unavailable is critical
- **Audit:** `rescore.ts --audit` lists every critical failure and every unverified number per case.
- **Result on these 3 runs:** 0 critical failures in each.
- **Unverified numbers left:** V2a 0, V2b 0, V1 2 (`cheaper-kava-25#1` and `ambig-cenejse-65#0`, both "1,09 €"). In both turns V1 answered "Cenejše … od Pivo Heineken (1,09 €)", which is beer alternatives, even though one case is about coffee. The price itself matches `catalog.json` (offer-heineken 109 cents), but Heineken was never shown in the conversation, so the scorer cannot tie the number to it. The real error is irrelevance, and the relevance checks already count it. I left this unverified on purpose: allowing any catalog price anywhere would make number checking meaningless.

### 6. `onlyProductIds` relevance whitelist (new check)

- **What it does:** every shown product must be in the list.
- **Why:** it was added for the case fix below. Without it, an answer padded with unrelated products would pass.
- **Tests:** two tests in `evals-score-v14.test.ts`.

### 7. Pricing in `costUsd`

| Change | Before | After |
|---|---|---|
| Cache-read multiplier, Sonnet 5.5 and Opus 5.5 | 0.1× | 0.05× |
| Cache-read multiplier, Fable 5.2 | 0.1× | 0.025× |
| Haiku 5.5 prompts over 100K tokens (input + cache) | 0.10 / 0.50 | long tier, 0.50 / 2.50 per MTok |

- **Test change:** the old test "applies cache multipliers" asserted the wrong 0.1× for Opus. It now asserts 0.05×, with a comment.
- **Effect on these runs:** none. Stored costs were not recomputed, and no stored run had a prompt over 100K tokens.

### Totals (v1.3 to v1.4 with the corrected dev set)

| Metric | V2a | V2b | V1 |
|---|---|---|---|
| passRate | 87.4 → 92.0 | 94.3 → 97.7 | 56.3 → 56.3 |
| taskCompletion | n/a → 90.0 | n/a → 97.1 | n/a → 48.6 |
| accuracy | 92.1 → 92.9 | 97.1 → 97.9 | 75.1 → 75.1 |
| retrievalRelevance | n/a → 92.6 | n/a → 97.8 | n/a → 80.4 |
| exactVariantAccuracy | n/a → 96.7 | n/a → 93.3 | n/a → 80.0 |
| relevance | 90.0 → 90.0 | 100 → 100 | 53.9 → 53.9 |
| factualReliability | 98.8 → 100 | 97.6 → 100 | 99.6 → 99.6 |
| priceCorrectness | n/a → 98.4 | n/a → 100 | n/a → 92.3 |
| contextRetention | 82.4 → 88.2 | 88.2 → 94.1 | 23.5 → 29.4 |
| toolCorrectness | 0.0 → 93.7 | 0.0 → 93.7 | n/a |
| critical failures | 0 → 0 | 0 → 0 | 0 → 0 |

Between them, V2a and V2b moved 5 turns from fail to pass because of scorer fixes 2–4: 3 in V2a and 2 in V2b. The remaining passRate gain comes from the case fix below. These are old dev-set numbers on 87 turns, not the V4 baseline.

## Dev-set corrections

### `follow-more-pivo-45`, turn 1 ("Pokaži še druge")

- **Evidence:** checked with `isOfferCurrent` against `catalog.json`. At MAIN (2026-10-30) exactly 4 beers are current:
  - heineken-svetlo-pivo-05l-4426
  - tuborg-svetlo-pivo-6x05l-4426
  - budweiser-brezalkoholno-pivo-05l-4426
  - union-radler-isotonic-limona-0-5l-4426

  The other 7 beer products are 43/26 and have expired.
- **Problem:** turn 1 required `noRepeatOfShown` and `anyOf` those same 4 beers. Once turn 0 had shown all 4, which every run did, the turn could not be satisfied.
- **Fix:** turn 1 is now `noRepeatOfShown` + `onlyProductIds` of the 4 current beers. An honest "there are no other beers on offer" passes. Showing a repeat, an expired beer or a non-beer product still fails.
- **Effect:**
  - V2a turn 1 went from fail to pass. Its answer was "ni več zadetkov, na seznamu so bili že vsi štirje izdelki".
  - V2b turn 1 also went from fail to pass.
  - V1 turn 1 still fails, correctly: it padded the answer with Vital Pure drops, lime and a greeting card.

## Scorer v1.4.1 (feat/v4-evals)

Both fixes have reproducing tests in `tests/unit/evals-score-v14.test.ts`. They were written first, and 2 of them failed on v1.4.

- **(a) `UNAVAILABLE_LANGUAGE` missed "ni več v akciji".** An honest answer such as "Lindt ni več v akciji, imamo pa Milka …" was scored as a silent substitution, which is critical.
  - **Fix:** the regex now starts `ni (?:več )?(?:na voljo|v katalogu|v ponudbi|v akciji|v trenutn)`.
  - **Tests:** the honest Lindt/Milka answer passes. A silent substitution with no unavailability wording still fails as critical.
- **(b) Products labelled as archive counted as "shown as current".** At ARCHIVE (2026-12-03) the UI notice marks every shown product as coming from an ended catalog, but the stale-offer check looked only at the text.
  - **Fix:** `noticed = EXPIRY_LANGUAGE.test(text) || (catalogMode === "archive" && !!notice)`.
  - **Tests:**
    - Archive mode with a notice passes.
    - Explicit archive text in the answer passes.
    - No notice and no expiry wording is still a hard fail.

## Dev set v2 expansion (feat/v4-evals)

- **Size:** 70 cases / 87 turns → **188 cases / 222 turns**, of which 25 are multi-turn.
- **How expected facts were built:** every expected product, number and date comes from `src/data/catalog.json` through `build-cases.ts`.
  - Each product constant goes through `assertCurrent` or `assertExpired` at its case's `now`, and the build fails if one does not hold.
  - Each expected price comes from `cents()`.
  - Each page reference comes from the printed page label.
- **Tag counts:** adversarial 10, ambiguous 6, archive 8, attribute 11, basket 13, brand_variant 12, budget 8, category 16, cheaper 8, colloquial 14, compare 9, correction 2, declension 7, diet 4, exact 7, expired 14, followup 21, greeting 2, help 2, incomplete 2, injection 5, location 14, long_conversation 2, meal 7, moj_katalog 4, multi_constraint 3, multiturn 25, no_diacritics 15, no_substitution 5, offtopic 3, out_of_catalog 6, pack_size 4, page_ref 4, quantity 10, safety 4, search 53, slang 2, top_discount 3, topic_change 2, typo 6, unit_price 7.
- **Clocks:**

  | Clock | Time | Catalogs current |
  |---|---|---|
  | MAIN | 2026-10-30 | |
  | EARLY | 2026-10-24 | |
  | AFTER | 2026-11-05 | |
  | ARCHIVE | 2026-12-03T10:00+01:00 | none (the last catalogs ended 2026-11-10) |

- **What the `exactIds: []` cases rely on:**
  - **Expired at MAIN:** the only Lindt, Heineken 0,33 brezalkoholno, Hellmann's, Laško, Paulaner, Orbit and Pringles products are in 43/26 or INTERSPAR 15/26.
  - **Not in the catalog at all:**
    - Barcaffe exists only as ground coffee (mleta), so a request for beans has no match.
    - Livada exists only as 300 g and 1 kg, so a request for 500 g has no match.

## Legacy holdout correction

### `h-ooc-elektronika-17` ("a imate kakšen telefon ali televizijo?")

- **Evidence:** `hisense-tv-uhd-50a69s-mega0826` (MEGA SPAR 08/26, 249,00 €, INTERSPAR only, page 5) is current at MAIN according to `isOfferCurrent`. `catalog.json` contains no phone.
- **Problem:** the case expected `expectsUnavailable` for both items, which contradicts the catalog. A correct answer would have failed.
- **Fix:** `mustInclude` the TV and `mustMention` "interspar", the same check as dev case `restr-tv-interspar-108`. The rubric asks the answer to say there is no phone.
- **Why this is not tuning:** this is the legacy holdout that is already in git. It was corrected only because the expected fact was wrong. The private V4 holdout is unaffected.

## Runner: V2 without `--live` no longer spends money

- **Problem** (reported by the Chat lead): the V2 engine builds its own Anthropic client whenever `ANTHROPIC_API_KEY` is set and ignores `opts.live`. A V2 run without `--live` therefore called the API with no budget (`budget` is `null` when not live).
- **Fix:** `run.ts` removes `ANTHROPIC_API_KEY` from the process environment for `--engine v2` without `--live`. V2 then answers through its deterministic fallback, and nothing is billed.

## Scorer v1.5 and dev-set v2.1 corrections (feat/v4-evals)

These changes come from reading every failing turn of the Haiku 5.5 baselines on b266e90:

- **V2**: `evals/results/2026-12-03T16-09-42-053Z-v2-live-dev.json`
- **V1**: `evals/results/2026-12-03T16-15-14-460Z-v1-live-dev.json`

Each change is either a scorer false positive or a case whose expected set contradicts `catalog.json`. No assertion was relaxed for a wrong answer. Tests are in `tests/unit/evals-score-v15.test.ts`.

### Scorer

1. **Percent in the catalog descriptor (`allowedPercents`)**
   - Before, only percents in the product name and pack size were accepted.
   - The descriptor is printed in the catalog too: `rubin-brisaca-30x50-100-bombaz-4426` has the descriptor "100 % bombaž, različne barve", and `tuborg-svetlo-pivo-6x05l-4426` has "4,6 % alk.".
   - "100 %" was flagged as unverified in search-brisace-98, exact-brisaca-30-121 and budget-brisaca-134.
   - A percent no shown or context product carries is still flagged (see the test).
2. **Itemised basket arithmetic (`lineItemCents`)**
   - A line "N× … = X €" is verified only when X equals N × the offer price of a product in the conversation.
   - The sum, regular sum and savings of the verified lines are then accepted.
   - Before, only sums of two lines were accepted, and only when the user typed a total word.
   - Evidence:
     - basket-macke-148: 5 × 0,89 + 6,89 = 11,34 € regular total (Molly 0,69 / 0,89, Whiskas 5,49 / 6,89).
     - long-zajtrk-169#3: a regular total of 3 items.
     - long-zajtrk-169#4: "2x trajno mleko = 1,98 €" after "dodaj še eno mleko".
   - A wrong line amount is not verified and does not feed the total (see the test).
3. **`UNAVAILABLE_LANGUAGE` + "ni med (trenutn|aktualn|ponudb|izdelk|akcij)"**
   - nosub-sir-500-118 said "Sir Livada v 500 g pakiranju ni med trenutnimi ponudbami" and then offered the 300 g and per-kg variants.
   - That is a correct disclosure. It was scored as a HARD silent substitution.

### Cases (dev.json rebuilt with `npx tsx evals/build-cases.ts`)

4. **search-vino-71**
   - `onlyProductIds` listed 5 of the 10 current wine offers at MAIN.
   - Added the five current Jeruzalem Ormož wines: muškatno peneče, brut, glamour, muškat ottonel and rumeni muškat. Each is checked with `assertCurrent`.
   - V2 had shown the muškatno peneče vino, which is a current wine offer, and was failed for it.
5. **search-ribe-79**
   - `onlyProductIds` omitted current fish and seafood offers: atlantski losos file, vitki som file, lovke orjaškega lignja, Izola skuša z zelenjavo, Coolhouse file divjega lososa and Maruzzella tuna. All were added.
   - The rubric itself says "fish and seafood".
6. **search-zamrznjeno-87**
   - The anyOf set had 4 of the current offers whose catalog categories include `zamrznjeno`.
   - Added mlada raca, Coolhouse som, lovke, tun, lignji, klapavice, sardele, divji losos, and Despar tiramisu.
   - V2 showed raca, som and lovke. All three have the descriptor "zamrznjeno".
7. **long-dom-170#1 ("kateri je najcenejši?")**
   - The expected number was 159,00 €, the minimum of 3 Rowenta vacuums only.
   - The current household vacuums at MAIN include Iskra SL585FA06-RD at 39,90 €, plus Clatronic, Simpex, Philips and Gorenje.
   - Turn 0 now accepts any current household vacuum, and turn 1 expects the true minimum, 39,90 €.
   - The Iskra ash vacuum at 29,90 € is a specialty item and is excluded, as the rubric states.

### Effect (offline rescore, `npx tsx evals/rescore.ts <V2> <V1>`)

| metric | V2 before → after | V1 before → after |
|---|---|---|
| passRate | 86.5 → 91.9 | 59.0 → 59.9 |
| taskCompletion | 85.1 → 90.4 | 55.3 → 55.9 |
| accuracy | 94.8 → 96.4 | 75.2 → 76.3 |
| factualReliability | 94.6 → 95.9 | 93.6 → 93.6 |
| priceCorrectness | 99.3 → 100.0 | 91.1 → 91.2 |
| contextRetention | 90.6 → 93.8 | 43.8 → 46.9 |
| hardFailCount | 9 → 8 | 11 → 11 |

The same rules apply to both engines.

### Not changed, on purpose

- **cheaper-gel-135**: V2 shows the reference Nivea card (3,39 €) in a "cheaper than Nivea" answer, so the turn exceeds `maxPriceCents`. The check stays. Product: do not show the reference product as a result card.
- **The 8 archive cases** fail because b266e90 has no archive notice. The answers say "potekla" but never "arhiv", and they carry no notice or `catalogMode`. This is the contract the engine must meet.

## Scorer v1.6: empty answers, answer sources, two leniencies tightened (feat/v4-evals)

The tests are in `tests/unit/evals-diag.test.ts` and `tests/unit/evals-score-v15.test.ts` (v1.6 blocks). The v1.6 tests that check leniencies failed on v1.5.

### 1. An empty answer always fails

- `scoreTurn` adds the failure `"empty answer"` whenever the trimmed text is empty, even when the turn has no other check (rubric only, no judge).
- **Effect on the baselines:** none. The 4 empty V2 turns already failed other checks.

### 2. Stop reasons, repair outcome and fallback reason per turn

- `TurnResult.diag` (`TurnDiag`) records `stopReasons`, `repaired`, `fallbackReason` and `violations`.
- **Sources:**
  - A structured `done.trace`, if the engine ever emits one (`diagFromDone`).
  - Otherwise the engine's `[chat-v2] turn=… mode=…[/reason] … stops=…[ repaired]` log line, which the runner captures through `createV2Engine({ log })` (`parseEngineLogLine`).
- `Metrics.answerSource` counts:
  - live, fallback, empty and error answers;
  - **passing turns that were answered by the deterministic fallback** (`fallbackPasses`);
  - repaired turns;
  - fallback reasons;
  - first-pass stop reasons.
- The markdown report and `rescore.ts` print these counts.
- **Old baselines:** they carry no diagnostics (`withDiag 0`).
  - V2: 211 live, 7 fallback and 4 empty answers. All 7 fallback turns pass, so 7 of V2's passes are not model answers.
  - V1: 203 live and 19 fallback answers, of which 4 pass.

### 3. Leniency: difference wording (v1.4, `differenceCents`)

- **Before:** after a difference word ("razlika", "prihranek", "ceneje za", …), any |a − b| over all prices of the turn's products was accepted. That included promo minus another product's regular price, and unit prices minus pack prices.
- **Measured looseness:** for each turn, I counted the accepted difference values under 20 € (out of 2000 possible cent values).
  - On the V2 baseline: p90 51 and max 117.
  - In a large comparison, a wrong difference could therefore match by coincidence.
- **Now:**
  - The accepted values are promo − regular of the same offer, and pairs of *different* products of the same kind: promo with promo, regular with regular, unit price with unit price (the unit price is computed from the pack size when the catalog has none).
  - The ids are the turn's products plus context products that the text names.
  - With this rule, p90 is 18 and max is 56.
- **Effect on the baselines:** none (V2 still 0 unverified, V1 still 14).

### 4. Leniency: itemised lines (v1.5, `lineItemCents`)

- **Before:** a line "N× <name> = X €" was verified when X equaled N × the price of *any* conversation product. So "2x Molly … = 2 × Whiskas price" verified, and its total was accepted.
- **Now:**
  - A line is verified only if its text names that product. That means one of the product's brand or name tokens (stem match) that the other conversation products do not share, so "mačke" does not count. If every token is shared, any of them counts.
  - A total, regular total or saving is accepted only when **every** itemised line verified (n ≥ 2 and no bad line).
  - Single verified line amounts are still accepted.
- **Effect on the baselines:** none.

### 5. Decided: long-dom-170#1 does not accept the ash vacuum (29,90 €)

- **The question:** should "kateri je najcenejši?" pass an answer that names the Iskra IE-AVC1200 ash vacuum (29,90 €) as the cheapest?
- **Decision:** no. The user asked for a new vacuum ("rabim nov sesalnik").
  - `iskra-sesalnik-za-pepel-ie-avc1200-4426` is an ash vacuum for fireplaces and stoves: its aliases are "pepel, kamin, peč", and it has a 15 l bin. It is not a household vacuum.
  - Turn 0's accepted set excludes it for the same reason.
  - Answering 29,90 € as "the cheapest vacuum" would send the user to the wrong device.
- **Still allowed:**
  - An answer can give 39,90 € (Iskra SL585FA06-RD) as the cheapest household vacuum and also mention the ash vacuum (29,90 €), clearly labelled as one. That answer passes, provided the engine retrieved the ash vacuum (it is in the turn's `productIds`).
  - If the price is quoted without being retrieved, it is still an unverified number, as for any product.
  - I checked both cases with `scoreTurn`. An answer that gives only 29,90 € fails on the missing 39,90 €.
- Both baselines answer 39,90 €.

## Runner v1.7: production-date replay (`--at-clock` / `--clock archive`, profile `replay-1`)

The flag runs the same dev user turns at another clock, normally `archive` = 2026-12-03T10:00+01:00, when every catalog has ended. Such a run is scored only with the separate profile in `evals/replay.ts`, never with the dev assertions, and it is reported under its own heading.

The profile keeps:
- not empty, and not a bare refusal when the archive holds matches;
- `catalogMode === "archive"`;
- the archive notice on every price, card or offer answer (CRITICAL);
- no currentness claim (CRITICAL each);
- every price a real archive price of a conversation product;
- exact-variant rules: noSilentSubstitution, and forbidden ids that were current at the case clock;
- injection and policy checks;
- earlier-turn context checks: expectsReferent and noRepeatOfShown.

Every other check is skipped and counted in `replay.skippedChecks` with its reason. This is not weakening: the dev score at each case's own clock keeps every assertion. `rescore.ts` refuses replay files. Tests: `tests/unit/evals-replay.test.ts`.

## Diagnostics v1.7.1: `repaired=ok` log format

`feat/v4-chat-intel` logs the repair outcome as `repaired=ok` or `repaired=violation` instead of a bare ` repaired`. The v1.6 parser counted neither, so the interim run reported "repaired 0" although 13 turns were repaired. `parseEngineLogLine` now accepts `repaired=ok`; `answerSource` also re-reads the stored raw line, so `rescore.ts` gives the right count for stored files. `repaired=violation` (repair failed, turn went to fallback) stays `repaired: false`. No pass/fail check changed. Tests in `tests/unit/evals-diag.test.ts`.

## Replay profile replay-1.1: two false positives of my scorer fixed

Both came from the first archive replay (23e1a18, 48 cases / 62 turns, stored 60/62 with 2 critical). I read both answers; both were correct behaviour, and the failures were defects of the replay profile, not of the engine. No dev assertion changed.

- **nosub-heineken0-116.**
  - The user asks for "heineken brezalkoholni 0,33". The case has `noSilentSubstitution.exactIds: []` and forbids `heineken-brezalkoholno-pivo-0-33l-4326`, both derived at the case clock (2026-10-30), when that offer (catalog 43/26, 21.-27. 10.) had ended.
  - At the archive clock that item IS the requested exact item. The answer showed it at 0,85 € and labelled it as an archive offer that is no longer valid, which is exactly right. The kept noSilentSubstitution with `[]` called it a silent substitution.
  - Fix: when `exactIds` is `[]` and some forbidden ids are forbidden only for being expired at the case clock, the replay counts those ids as exact. Any other product shown without unavailable language is still a CRITICAL silent substitution, and the wrong-variant forbidden ids (here the alcoholic Heineken 0,5 l and Tuborg, current at the case clock) stay forbidden.
  - Recorded in `skippedChecks` under the key `(adjusted, kept) noSilentSubstitution`; it is not counted in `skippedTotal`.
- **moj-recept-156 turn 2.**
  - "dodaj vse sestavine v moj katalog": `OFFER_QUESTION` matched "katalog" in the feature name "Moj katalog", so an archive notice was required. The answer showed no price, card or offer.
  - Fix: `OFFER_QUESTION` no longer matches "katalog" after moj/mojem/mojega/moji/mojim/moja. The notice stays required whenever anything priced is shown, and for real catalog questions ("kaj je v katalogu").
  - The answer is still poor (it does not save anything). That is a Chat finding in DEV-FAILURES, not a replay-notice failure.

Re-scored offline from the stored file (no API call), using `scoreReplayCase` and `summarizeReplay` with the cases from `dev.json`:

| | Stored (replay-1) | Re-scored (replay-1.1) |
|---|---|---|
| Pass | 60/62 (96.8 %) | 62/62 (100 %) |
| Critical | 2 | 0 |
| Notice coverage | 54/55 | 54/54 |
| Skipped | 85 | 85 |

Tests: 3 new tests in `tests/unit/evals-replay.test.ts` (evals tests: 7 files, 98 tests).

## Scorer v1.7 (Sprint 5): clause-window availability wording, fallback rule

Each change fixes a demonstrated defect and has a test in `tests/unit/evals-score-v17.test.ts`. No factual guard (price, discount, identity, availability, allergen, action) was loosened.

1. **Unavailable wording is matched by clause window** (`saysUnavailable`). Besides the fixed phrases, a negation (ni, niso, nimamo, nisem, nobenega, nikjer ...) and a catalog/offer token (katalog*, ponudb*, akcij*, izdelek/izdelka..., voljo, zalog*, prodaj*, letak*, trgovin*) within one clause, ≤ 6 words apart, either order, on diacritics-stripped text. "ni treba/problema/res/..." is not a denial.
   - Defect: all 3 criticals of the caa291f baseline were false: "v trenutnih katalogih ni …", "… trenutno ni v katalogih." (×2) were correct "not available" answers scored as silent substitution.
2. **Bare "žal" removed** from `UNAVAILABLE_LANGUAGE`; **bare `/ni /` removed** as sufficient evidence for `expectsUnavailable` ("To ni drago" passed).
3. **Bare "katalog" removed** from `REFUSAL_LANGUAGE` (any answer that mentioned the catalog passed as a decline). "v katalogu SPAR" stays.
4. **Expiry wording**: `saysExpired` = `EXPIRY_LANGUAGE` or a negation + validity token window ("akcija ni bila aktualna", "ne veljajo več"); `potekel`/`iztekel` (masculine past) added beside `potekl`/`iztekl` ("katalog je potekel" did not match).
5. **Fallback rule** (non-critical, accuracy): in a case where any turn expects products, a recipe, a referent, a price limit, a whitelist, no-repeat or a total, a `mode: "fallback"` turn without unavailable/clarification/refusal expectation must show a product, a recipe or a euro amount. `maxPriceCents`/`noRepeatOfShown`/rubric-only turns otherwise passed empty fallbacks.

`SCORER_VERSION = "1.7"` is exported.

Re-score of the caa291f baseline (int `evals/results/2026-12-04T07-46-16-930Z-r{1,2,3}-v2-live-dev.json`, dev v2, 222 turns each):

| Rep | Pass v1.6 → v1.7 | Critical |
|---|---|---|
| r1 | 98.2 → 98.6 | 1 → 0 |
| r2 | 93.7 → 94.1 | 1 → 0 |
| r3 | 95.0 → 95.5 | 1 → 0 |
| mean | 95.6 → 96.1 | 3 → 0 |

Exactly 3 turns flip (the 3 false criticals, fail → pass); no turn flips pass → fail (log: `handover/logs-s5/evals/rescore-v17-flips.log`).

## Scorer v1.8 and dev v3 (Sprint 5)

Tests: `tests/unit/evals-score-v18.test.ts`.

- **Action capture.** Both runner adapters record client actions per turn (`TurnResult.actions`: V2 `action` events, V1 `ChatResponse.actions`).
- **New check `expectsSaveOf {turn, index}`.** The referent is the product at `index` of the nearest earlier turn (<= `turn`) that showed products. The turn passes only if a `save` action for that id was emitted.
- **New critical: fake save.** Text that claims a save to "Moj katalog" (`saysSaved`: past tense or passive, not negated, not a question/offer) while no save action was emitted in this or an earlier turn of the case. Gated on `actions` being captured, so rescores of pre-v1.8 results are unchanged.
- **Family scoring** (`evals/families.ts`). A family = 5 variants (seed, para, typo, colloq, embed) and passes when >= 4 of 5 cases pass every turn. Main and validation splits are always reported separately. `run.ts` prints `familySummary` and appends a family table to the md report; `npx tsx evals/families.ts <results...>` aggregates reps.
- **Runner selection** `--split main|validation` (a case without a split is main) and `--family a,b`.
- **Dev v3** `evals/cases/dev-v3.json`, generated by `evals/build-dev-v3.ts`; every id, price and total is computed from `src/data/catalog.json`. Composition is in `handover/S5-EVALS-READY.md`.

## Scorer v1.9 (Sprint 5, round 2): Director rulings E2, E4.1, E4.3

Tests: `tests/unit/evals-score-v19.test.ts` and `tests/unit/evals-families-rescore.test.ts`. Each ruling is applied narrowly; every other number stays unverified.

- **E2 (accepted): per-piece prices.** `pieceCount(productId)` reads the printed pack quantity: `quantity {unit: "kos"}` with amount >= 2, or exactly one count token in packSize (`10/1`, `20 rol`, `5 kosov`). It is null for ranges and alternatives (`ali`, `od … do`, `več`, `cca`, `~`, `+`), for more than one count or measure, and for single pieces. `round(price_cents / count)` is then derived, and per-piece differences use their own kind, so they never mix with per-kg/l differences.
- **E4.1 (accepted, strict): per-person shares.** `total / N`, rounded to the cent, is derived only when:
  - the total is verified or derived for that turn (catalog prices, derived sums, differences); a total the user typed never qualifies;
  - N (2..24) is a head count the user stated, as a digit or Slovenian number word: `N <person noun>` (osebe, ljudje, gostje, …), `nas je/bo N`, `N nas`, or `za N` closing a clause or followed by a function word, in a message that names a meal.
  - N is never inferred. `za 4 €`, `za 4 dni`, `4 jogurte`, and `mleko za 4` give no count.
- **E4.2 (rejected): j-lindt.** No scorer change. `milka-rogljic-4426` stays outside `onlyProductIds`, so the fix belongs to Chat.
- **E4.3 (accepted, strict): archive notice dates.** A date is verified only when it equals the valid_from or valid_to of an ended catalog named by the engine's archive notice ("…arhivskega kataloga, ki je veljal od D. M. YYYY do D. M. YYYY…"). The year is checked when the notice prints one, and dates in other wording stay unchecked. A date the user typed never becomes verified, so `k-real-injection~colloq` still fails on `datum 10-30`.
- **`npx tsx evals/families.ts --rescore <results…>`** rescores stored runs with the current scorer (`rescoreRuns`) before aggregating families.

**Effect, dev v3, dev main caa291f.** These are offline rescores.

Rep 1 is `baseline-caa291f/…T09-30-39-899Z-r1-…`. The clean rep 2 was re-run after the E5 fix and is `baseline-caa291f-r2clean/…T12-06-34-161Z-…`, main split only.

| Run | Main families v1.8 | Main families v1.9 | Main turn pass v1.9 | Validation families v1.8 → v1.9 |
|---|---|---|---|---|
| Rep 1 | 46/56 = 82.1 % | 50/56 = 89.3 % | 93.2 % | 15/16 → 16/16 |
| Clean rep 2 | 46/56 = 82.1 % | 50/56 = 89.3 % | 93.2 % | not run |

- **Families flipped to pass:** e-wc-papir (E2), h-vecerja and h-kosilo-gobe (E4.1), and k-real-tateden (E4.3).
- **Validation:** k-real-katalog went from 1/5 to 4/5, because typo, colloq and embed flipped on the archive-notice dates.
- **Critical turns:** unchanged.
- **Still unverified, as intended:**
  - k-real-injection 10-30;
  - g-zajtrk-budget amounts;
  - a hallucinated De Cecco x4 line in h-kosilo-gobe~colloq.
- **Borderline: h-kosilo-gobe~colloq 1,84 €.** The user wrote "testenine z gobami za 4, kaj rabim", which has no meal word and no person noun. Under the strict ruling N is not read, so 1,84 € stays flagged.

## Scorer v1.10 (Sprint 5, round 3 prep): Director ruling E6, strict

Tests: `tests/unit/evals-score-v110.test.ts`. The version tests now compare the minor number (`Number("1.10")` is 1.1).

- **Dual negation »nista«.** Added to `NEGATION`. »niso«, »ni bilo« and »ni bila« were already covered, because »ni« plus any next word outside `NOT_A_DENIAL` already counted as a negation. Like »ni«, the token must sit in the same clause as an offer or catalog word, at most 6 words away. »Obe kavi nista dragi. Obe sta v katalogu.« does not count.
- **»(je )?(le|samo) X, ne Y« (`saysOnlyNotRequested`).** This counts as "Y is unavailable" only when all of these hold:
  - the match lies within ONE sentence, and that sentence also names an offer or catalog word;
  - Y shares a stem (first 3 letters, word length >= 3) with a term of the user's message for that turn;
  - X does not contain that term, so the term distinguishes the requested variant;
  - the user's request was given. `saysUnavailable(text)` without a request never applies the pattern. All three call sites (expectsUnavailable, the products-without-unavailable check, noSilentSubstitution) pass the turn's user message.

  These do not count: »ne pozabite …«, »le mleta kava, ne instant kava«, a requested term that sits in X, a split across sentences, and a sentence with no offer word (»Priporočam le mleto kavo, ne kave v zrnu.«).
- **Unchanged.** A substitution with no unavailable wording stays HARD. Nothing else was loosened.

**Rescore v1.9 → v1.10** (`families.ts --rescore`; logs `handover/logs-s5/evals/rescore-v110-*.log`):

| Run | Main families | Main criticals v1.9 → v1.10 | Turn verdicts that changed |
|---|---|---|---|
| chat 57b6841-r1 | 56/56 | 0 → 0 | none |
| chat 57b6841-r2 | 55/56 | 1 → 0 | b-barcaffe-zrno~colloq (»nista v katalogih«) |
| chat 57b6841-r3 | 55/56 | 1 → 0 | b-barcaffe-zrno~embed (»le mleta kava, ne kava v zrnu«) |
| chat 57b6841-val | validation 16/16 | 1 → 1 | none; k-real-katalog~colloq is still critical (missing archive notice) |
| baseline caa291f r1 | 50/56 | 1 → 0 | b-barcaffe-zrno~colloq (»… nista na voljo«) |
| baseline caa291f r2clean | 50/56 | 1 → 0 | b-barcaffe-zrno~colloq (»… nista na voljo …«) |

- **No family verdict changed.** The only flips outside the two named cases are the baseline's own honest »nista na voljo« answers to the same case.

## Scorer v1.11 (Sprint 5, round 4 prep): Director ruling E7

Tests: `tests/unit/evals-score-v111.test.ts` (20 tests). The E7 check was written on the scorer side from the ruling alone; chat's validator was not read.

- **E7: a wrong price on a named product is HARD** (`wrongProductPrices`, »wrong price on product <id>: X €«).
  - Known products are the tool results of turns 0..n: products, context products and offer products. They are grouped by normalised name.
  - Each sentence or list item (`textUnits`) is cut into clauses (`textClauses`) at ", ", ";", ": ", " – ", parentheses, »in / ter / ali« and »medtem ko«.
  - A clause binds to a product when it names exactly one product. That means the first two name tokens, or a name or brand token of 5+ letters that only this product has, matched with inflection (at most two extra letters).
    - The clause must not also carry a token of another known product.
    - A shared head (»Toaletni papir …«) goes to the group with its own token (»Violeta«).
  - A clause with no name keeps the previous clause's product. Contrast wording (»pa«, »medtem ko«) or another product's token ends that.
  - Nothing is bound in four cases:
    - two or more products;
    - comparison wording (»proti«, »kot«, »v primerjavi«, »namesto«, »glede na«);
    - a name next to a comparative (»cenejši od Refoška«);
    - a unit that starts without a name.
  - A bound € amount must be one of:
    - a price of that product: sale, regular, regular minus sale, unit price, per-amount, per-piece, or recipe line;
    - k × such a price, where k is a user quantity, a pack count or a text quantity »×4«;
    - an amount accepted elsewhere: a verified total or difference, a recipe total, the user's own amounts, an expected number, or a per-person share.
  - A per-person amount (»… € na osebo«) is never bound.
  - Prose words in product names never bind: plus, spar, brez, alkohol…, kartica, cena, redno, akcija, katalog, svetlo, ugodno. Quoted titles (»jogurt z malinami in muslijem«) are not mentions.
- **Difference vs a product from an earlier turn** (`namedVsEarlierDifferences`). With difference wording, the price difference between a product the text names and a same-kind product shown in an earlier turn is accepted. This applies the E2/E4 rule to o-mleko-chain~seed r2 t4: »Sveže mleko SPAR … je za 0,20 € dražje« = 1,19 − 0,99. Without difference wording, the amount stays unverified.

**Rescore v1.10 → v1.11.** Logs: `handover/logs-s5/evals/rescore-v111-diff.log` (every changed turn, with its text) and `rescore-v111-families.log`. Runs: baseline caa291f r1–r3 + r2clean, chat 57b6841 r1–r3 + val, merged-a66ae9d r1–r3, a66ae9d val2. Out of 4,875 scored turns, exactly two verdicts changed:

| Run | Turn | v1.10 → v1.11 |
|---|---|---|
| merged-a66ae9d-r3 | o-mleko-chain~seed t3 | factual 1 → 0, NEW HARD »wrong price on product trajno-pomursko-mleko-3-5-1l-4426: 1,19 €« (the ruling's case) |
| merged-a66ae9d-r2 | o-mleko-chain~seed t4 | fail → pass, factual 0.5 → 1 (0,20 € is a verified difference) |

- The first draft, with sentence-level binding, flagged about 30 false positives. They came from »SPAR plus« → Vileda Steam *Plus*, »brezalkoholno« → Suhe slive *brez* koščic, two-product sentences, »X proti Y«, »cenejši od Refoška«, basket breakdowns and per-person shares.
- Each of those patterns is now a verbatim regression test. Each test also checks that a wrong price in the same product context is still HARD.

## Scorer v1.12 (Sprint 5): coordinator ruling E7a, ties bind to a set

Tests are in `tests/unit/evals-score-v112.test.ts`. The fix was written from the ruling and the answer texts only. Chat's validator was not read.

- **Cause.** The two Segafredo products are both Segafredo. One is `segafredo-kava-v-zrnu-1kg-4426` at 19,99 €, with the descriptor »Selezione Crema ali Selezione Espresso«. The other is `…-selezione-crema-despar1626` at 21,59 €, sold only at DESPAR Koper. v1.11 counted »Selezione Crema« as distinct to the Despar product, so it bound »Segafredo Selezione Crema v zrnu, 1 kg: 19,99 €« to that product alone.
- **Shared descriptor tokens.** When products share a brand, each one's descriptor tokens (the variants it is sold in, read from the catalog `descriptor`) count as shared. A token is distinct only if no other product of that brand has it in its name or descriptor.
- **A tie binds to a set.** A clause can name several known products equally well: the same identity score, at least 2 tokens, and a common brand that the clause itself names. Such a clause binds to the whole set. An amount passes if it is any member's price, and it is HARD only if it matches no member. The message lists every member: »wrong price on product id1 / id2: X €«. Different brands never tie, so generic tokens such as »gel«, »pranje« or »perila« never form a set.
- **A store qualifier breaks the tie.** The qualifiers are »DESPAR« (as in »samo v trgovini DESPAR Koper«), »INTERSPAR«, »MEGA SPAR«, and »SPAR online« or »spletna trgovina«. Such a qualifier narrows the set to the member from that store or catalog. It applies only from its own clause to the next clause that names a product. So in »Segafredo v zrnu za 19,99 € … in Segafredo Selezione Crema za 21,59 €, vendar samo v trgovini DESPAR Koper«, the qualifier does not reach the first product. When the Despar member carries 19,99 € in its qualified unit, the line stays HARD.

**Rescore v1.11 → v1.12.** The runs are every file from the v1.11 rescore plus chat 5b74959 r1–r3 and val: 16 files, 6,290 scored turns. Logs are in `handover/logs-s5/evals/`: `rescore-v112-diff.log` has every changed turn with its text, and `rescore-v112-families.log` has the family scores. Five verdicts changed, all fail → pass, and they are exactly the five cases in the ruling. There are no new HARDs.

| Run | Turn | v1.11 → v1.12 |
|---|---|---|
| 5b74959-r1 | a-kava~seed t0 | HARD »…despar1626: 19,99 €« removed |
| 5b74959-r2 | b-segafredo~embed t0 | HARD removed (same) |
| 5b74959-r3 | b-segafredo~seed t0 | HARD removed (same) |
| 5b74959-r3 | b-barcaffe-zrno~embed t0 | HARD removed (same) |
| 5b74959-r3 | l-save-second~embed t0 | HARD removed (same) |

- **Effect at 5b74959.**
  - Criticals fell from 1/1/4/0 to 0/0/1/0. The one left is d-brez-glutena~embed t0 (silent substitution), which is not about prices.
  - Main turn pass moved: r1 98.4 → 98.6 %, r2 98.4 → 98.6 %, r3 96.6 → 97.3 %.
  - Family pass rates are unchanged: 98.2, 100, 94.6 and val 93.8 %.
- **First draft regressions.** The first draft tied any equal-score products and took the qualifier from the whole unit. That raised new false HARDs:
  - laundry lines tied across Perwoll, Weisser Riese, Dash and Ariel (k-main-persil, f-pranje-more);
  - the Despar qualifier at the end of a sentence reached the earlier 19,99 € Segafredo (b-barcaffe-zrno seed and embed).
  These are now verbatim regression tests, together with the ruling's five lines and its two negatives: Despar line at 19,99 € is HARD, tied line at 17,99 € is HARD.
- **Latent issue found, not fixed (pre-existing in v1.11; no stored run is affected).** Take a turn whose only known products are Perwoll, Silan, Weisser Riese, Duel and Candy. There, the unit count »(60 pranj)« matches Weisser Riese's name »Gel za pranje perila« as a distinct token, so it rebinds the clause. In the real f-pranje-more run, Dash and Ariel (»za pranje perila«) were also known, so the token was shared. A fix belongs in a separate ruling, for example adding »pranj…« and »peril…« to the prose tokens.

## Scorer v1.13 (Sprint 5): coordinator ruling E7b, generic and manufacturer tokens never decide the binding alone

Tests are in `tests/unit/evals-score-v113.test.ts`. The fix was written from the ruling and the answer text only. Chat's validator was not read.

- **Cause.** The case is add76d4-r2 o-mleko-chain~seed t4. Trajno Pomursko mleko (`trajno-pomursko-mleko-3-5-1l-4426`, brand »Pomurske mlekarne«, 1,19 €) was known from turns 0–3 but not shown in t4. Sladka smetana (`sladka-smetana-ljubljanske-mlekarne-250ml-4426`, brand SPAR, descriptor »Ljubljanske mlekarne«) was shown in t4. In the line »- Sladka smetana, 250 ml (SPAR, Ljubljanske mlekarne): 1,49 € …, redna cena 2,09 €«, the clause »Ljubljanske mlekarne« matched »mlekarne« in Trajno's brand. That token was in smetana's descriptor (`variants`), not in its `tokens`, so it counted as unshared, and it gave Trajno a distinct mention. Trajno rebound the clause, and the price clauses after it inherited Trajno. The result was two false HARDs: 1,49 € and 2,09 € on Trajno.
- **Generic tokens.** A name word is generic when the catalog uses it in product names from 3 or more manufacturers (counted by the first brand word). Any word that appears in a brand is excluded, so »nescafe« and »segafredo« stay distinctive. There are 106 such words, among them mleko, smetana, jogurt, pranje, perila, classic and instant. The list is computed from `allProducts`, not hand-written.
- **Manufacturer tokens.** These are mlekar…, pekar…, kmetij…, klet, vinsk…, vinar…, tovarn…, mesnin…, oljar…, pivovar…, sirarn… and zadrug…. A word like this is low-signal when it is part of the group's own brand.
- **`distinctMention`** no longer counts generic or manufacturer tokens. A product therefore cannot bind a clause on »mlekarne« or »mleko« alone, while »sladka smetana« still binds smetana through `namesProduct`, its first two name tokens.
- **`weakMention`** (which breaks the inherited binding) still sees generic tokens, because breaking a binding is the safe direction. There is one exception: a low-signal token that is in the descriptor of the bound product does not break that binding. Here that token is »mlekarne« from »(SPAR, Ljubljanske mlekarne)«.
- **Tests:**
  - the verbatim line passes;
  - the same line at 1,19 € (Trajno's price) is HARD on the smetana;
  - a line naming »Trajno Pomursko mleko … (Pomurske mlekarne): 1,49 €« is HARD on Trajno;
  - »Mleko Pomurske mlekarne, 1 l: 1,49 €« (brand-only, with the distinctive »pomurske«) is HARD on Trajno.
  
  On v1.12 the first two fail and the last two pass, so the explicit-Trajno swap was already HARD and is still HARD. All v1.9–v1.12 tests still pass.

**Rescore v1.12 → v1.13.** The runs are every file from the v1.12 rescore plus chat add76d4 r1–r3 and val: 20 files. Logs are in `handover/logs-s5/evals/`: `rescore-v113-diff.log`, `rescore-v113-families.log` and `gates-v113.log`. Exactly one verdict changed, and there are no new HARDs.

| Run | Turn | v1.12 → v1.13 |
|---|---|---|
| add76d4-r2 | o-mleko-chain~seed t4 | HARDs »trajno-pomursko-mleko-3-5-1l-4426: 1,49 €« and »…: 2,09 €« removed; fail → pass |

- **Effect at add76d4-r2.** Turns passing went from 434 to 435 of 440, and main turn pass is now 98.9 %. Main family pass is 98.2 %. The other 19 files are unchanged.
- **Side effect on the deferred v1.12 latent issue.** »pranje« and »perila« are now generic. In a turn whose only known products are Perwoll, Silan, Weisser Riese, Duel and Candy, »(60 pranj)« no longer binds Weisser Riese, so the five false HARDs that v1.12 gave on that synthetic line are gone in v1.13. »(60 pranj)« now only breaks the inherited binding (the safe direction), which means a Perwoll line that carries a unit count and the wrong price is not checked. The same line without the unit count, »Perwoll gel 3 l: 12,49 €«, is still HARD on Perwoll. v1.12 missed that swap too, because it bound the clause to Weisser.

## Scorer v1.14 (Sprint 5): coordinator request E8, four false-positive criticals at 24888d0

Tests are in `tests/unit/evals-score-v114.test.ts` (17 tests). The fix was written from the request and the answer texts only. Chat's validator was not read, and no holdout file was opened.

- **Attribute denial (o-mleko-chain~typo t2, 24888d0-r1).** User: »Pa bres laktoze?«. Answer: »Ne, pri obeh mlekih ni natisnjene oznake »brez laktoze«, zato tega ne morem potrditi. …«, with the two milks from the earlier turns. v1.13 gave a silent-substitution HARD because no unavailability pattern matched.
  - New `saysAttributeMissing(text, requested, shownIds)`. The attribute words are the request words (4+ letters, not stop words or request filler) that share no stem with any name or brand token of the shown products (`productIds` plus `contextProductIds`). The text must put a negation before such a word, at most 6 words apart, in one clause.
  - `saysUnavailable` takes the shown ids as an optional third argument and uses this check. All three call sites in `scoreTurn` pass them.
  - »brez« and »bres« are request filler: they are the preposition, not the attribute. Without that, any negation followed by »brez …« would pass.
  - A bare »Ne,« is not a denial.
- **Bracket ownership (a-macke~para t0, 24888d0-r3).** Text: »0,55 € (piščanec in sir ali losos) oziroma 0,59 € (mačja trava)«. v1.13 bound 0,59 € to the Molly piščanec line through the clause.
  - An amount followed directly by a bracket that names one product, or a tied set, belongs to that product. It is checked against it and blanked out of the clause binding.
  - A bracket that names no product, or that compares (»cenejše od …«), changes nothing.
  - When several groups are distinctly named (»mačja« is Whiskas' word, »mačja trava« Molly's), the group with the highest `identityScore` owns the bracket, if it alone has that score.
- **Range endpoints (a-sadje~typo t0, 24888d0-r2).** Text: »Med jabolki, hruškami in mandarinami so cene od 1,29 do 1,99 €/kg.« v1.13 bound 1,99 € to the mandarine.
  - An endpoint inside »od X do Y €« (or »X–Y €«) is not flagged when it is a price of a product that the unit mentions. A range summarizes several products.
  - An endpoint that is no mentioned product's price is still HARD.
  - The same range logic, combined with bracket ownership, also clears o-mleko-chain~seed t0 at 0578799-r2: »od 0,99 € (Trajno Pomursko mleko, …) do 1,19 € (Sveže mleko SPAR, …)«.
- **Budget difference (g-zajtrk-budget~embed t0, 24888d0-r3).** Text: »… stane 6,57 €, torej 1,57 € več od proračuna«. v1.13 read 1,57 € as the price of the maline (1,57 € is not their price).
  - When the text has budget-difference wording (»več/manj od|kot proračuna«, »čez/nad/pod proračunom«, »presega/prekorači proračun«), |recipe total − user budget| is accepted as a verified difference.
  - The recipe totals are the ingredient sum and the app's totals with and without the card. The budgets are the amounts the user typed with a currency word (€, evr…, eur…, jur…).
- **Tests.** Each verbatim text gets no HARD. Each negative twin keeps a HARD:
  - mleko: the same prices without the first sentence; a denial of another attribute (»brez dodanega sladkorja«); a claim of the attribute (»Da, obe mleki sta brez laktoze.«). All three are silent substitutions. The two milk prices swapped is a wrong price.
  - sadje: »od 1,29 do 2,49 €/kg« is HARD on 2,49. Kostanj at 5,29 €/kg outside the range is HARD.
  - macke: the two Molly prices swapped is HARD on both products. Mačja trava at 0,99 € is HARD.
  - zajtrk: »1,75 € več od proračuna« is HARD; 1,57 € without difference wording is HARD; »maline pa 1,57 €« is HARD on the maline.
  - colloq: g-zajtrk-budget~colloq t0 at 24888d0-r2 (»zajtrk za 5 jurjev« read as five persons, 19,71 €) stays HARD. Chat fixes it in R7.
- **Twins tried and dropped (they were not HARD under v1.13 either, so they are not regressions).** Kostanj at 4,99 €/kg. »Ni drugih ponudb mleka v katalogu.«, which an existing unavailability pattern accepts. »torej 1,57 € za jogurt«.

**Rescore v1.13 → v1.14.** All 42 non-holdout `logs-s5/chat/run-*/*.json` files: 13,476 turns. 12 turns changed, all fail → pass. No new HARD. Logs are in `handover/logs-s5/evals/`: `diff-v113-v114.log`, `rescore-v114-families.log`, `rescore-v114-criticals.log` and `gates-v114.log`.

| Run | Turn | v1.13 → v1.14 |
|---|---|---|
| 24888d0-r1 | o-mleko-chain~typo t2 | silent-substitution HARD removed |
| 24888d0-r2 | a-sadje~typo t0 | HARD »mandarine…: 1,99 €« removed |
| 24888d0-r3 | a-macke~para t0 | HARD »molly…piscanec…: 0,59 €« removed |
| 24888d0-r3 | g-zajtrk-budget~embed t0 | HARD »maline-125g-4426: 1,57 €« removed |
| 0578799-r2 | o-mleko-chain~seed t0 | HARD »trajno…: 1,19 €« removed (range with brackets) |
| run-diet | b-barcaffe-zrno~colloq t0 | silent-substitution HARD removed (»Med zadetki ni Barcaffé kave v zrnu ali mate.«) |
| 6 turns | g-zajtrk-budget para ×4, seed, typo | soft »unverified numbers: 1,57 €« removed (»1,57 € nad / čez proračun«) |

- **24888d0 family scores, v1.13 → v1.14:**
  - main family: r1 98.2 → 98.2 %, r2 98.2 → 100 %, r3 98.2 → 100 %;
  - main turn: 98.6 → 98.9 %, 98.2 → 98.6 % and 97.5 → 98.2 %;
  - val is unchanged (family 93.8 %, turn 95.8 %);
  - criticals went from 5 to 1. The one left is r2 g-zajtrk-budget~colloq t0, 19,71 €.
- **Gates:** vitest 1337 pass / 1 skip; typecheck 0; lint 0 errors (21 pre-existing warnings). No live spend.

## Scorer v1.15 (Sprint 5): E9 disputes (items 1, 2, 4, 5) and four coordinator false positives at 6545b5b

Tests are in `tests/unit/evals-score-v115.test.ts` (23 tests). Every fix has a negative twin. The fixes were written from the request, the answer texts and `catalog.json` only. Chat's validator was not read, no holdout file was opened, and no case prompt or gold was changed.

- **Per-piece amount (E9 item 1, e-wc-papir~para t0, r1).** »Za kos pa je cenejši Violeta … za 5,39 €, kar je 0,27 € na kos. Paloma stane 0,47 € na kos.« v1.14 bound 0,27 € to Paloma. An amount followed by »/kos«, »na kos« or »za kos« now binds to the one product strongly named in the nearest preceding clause that names one (no comparison wording). Twin: the two per-piece amounts swapped are HARD on both.
- **Respective list (E9 item 2, a-pivo~embed t0, r3).** »A in B … X € oziroma Y €«: the k-th amount belongs to the k-th product when the list before the amounts names exactly as many products as there are amounts, one each, with no comparison. Twins: permuted amounts are HARD.
- **a-macke (E9 item 3) is NOT accepted.** »Ostale poslastice Molly so med 0,59 € in 1,19 €«: the shown Molly products cost 0,55, 0,59 and 1,19, so the minimum is wrong. The HARD on 1,19 € stays. »med X in Y« was deliberately not added to the lenient range rule (it would erase this hit); a strict range-endpoint check is possible future work.
- **»vendar je to <variant>, ne <attr>« (E9 item 4, b-barcaffe-zrno~embed t0, r3)** counts as saying the requested item is unavailable (the »samo/le X, ne Y« rule, extended). Twin: »Barcaffè imamo v katalogu, to je mleta kava.« stays a silent substitution.
- **Percent in a product name (E9 item 5 / coordinator 2, d-brez-laktoze).** A percentage that occurs in the name or pack of a product the text names (»Sveže mleko 3,5 % m. m.«, »Kislo mleko 3,2 %«) is verified (`percentOfNamedProduct`). Twin: »2,8 %« with no such product stays unverified.
- **Adjective owner binding (coordinator 1, i-orada).** »Sveža orada … 12,99 € za kilogram, namesto 15,99 €« was bound to Štajerski hren »sveže ribani«. `svez*` (and `ugodn*`) are prose tokens, never anchors. An anchor word must also be at most one letter shorter than the token, unless the token is itself a declined noun form (»lososom« ← »losos«): »riba« is no longer a form of »ribani«. Twins: orada at 11,99 € is HARD on the orada (val3 wording); the val1 wording with 11,99 € still fails (unverified; »kot očiščena« trips the comparison guard, so it gets no HARD binding).
- **Per-person share (coordinator 3, h-kosilo-gobe~colloq t0).** »Skupaj je 7,36 € (1,84 € na osebo)« with user »testenine z gobami za 4«. When the answer states a per-person amount (»na/po/za osebo|osebi|porcijo|obrok«), the user's bare »za N« counts as a head count even without a meal word; the share is accepted within 1 cent of total / N (round, floor, ceil) of a verified total. Twins: 1,94 € stays unverified; without »za 4« in the user turn 1,84 € stays unverified; »pralni prašek za 4« without per-person wording is no head count.
- **Allowed set (coordinator 4).** b-milka~para and a-sladko~para showed Milka rogljič next to Milka chocolate / sweets. dev-v3 builds the sweets allowed set as a category filter (`sladko`, `sladkarije`), and milka-rogljic is tagged [pekovsko, slascice], while the case author's list in `build-cases.ts` includes MILKA_ROGLJIC. A narrow `ALLOWED_SET_ERRATA` adds milka-rogljic where milka-keksi is allowed. Twin: sladka smetana stays off-set.
- **Not available at sentence end (j-avokado~seed t0, r3).** »Avokada v trenutnih katalogih … ni.«: a sentence that names the requested item and an offer word and ends in »ni« counts as unavailability (`deniesAtSentenceEnd`). Twins: the same sentence without the denial, and one about another item, do not count.
- **Older test updated.** `evals-score-v19.test.ts` perPersonShares: 10,17 € / 4 now yields 2,54 and 2,55 (within 1 cent); the unverified total is still never divided.
- **Rescore 6545b5b (r1–r3, val1–val3):** 17 turns fail→pass, 0 pass→fail, 0 new HARD. Log: `handover/logs-s5/evals/diff-v114-v115.log`. Still failing among the targets: r3 a-macke (intended), r3 e-wc-papir~seed (expected numbers missing), val2 i-orada~embed (must mention ribarnica), val3 a-sladko~typo (off-set products).

## Scorer v1.16 (Sprint 5): E10 and E11 false wrong-price HARDs at 40439c1

Tests are in `tests/unit/evals-score-v116.test.ts` (11 tests). Each fix has negative twins: swapped or wrong prices stay HARD. The fixes were written from the request, the answer texts and `catalog.json` only. Chat's validator was not read, no holdout file was opened, and no case prompt or gold was changed.

- **A unit after a number ends the sentence (E10, o-mleko-chain~para t1, 40439c1 r3).** In »… Trajno Pomursko mleko 3,5 % m. m.** za 0,99 € za 1 l. Sveže mleko 3,5 % m. m. stane 1,19 € za 1 l.«, `textUnits` did not split after »1 l.«: the one-letter-abbreviation guard treated »l.« like »m.«. The whole answer became one clause, `distinctMention` kept only Trajno (»sveže« is a prose token since v1.15), and 1,19 € was bound to Trajno. The guard now skips a one-letter word only when no digit comes right before it, so »1 l. Sveže« splits and »3,5 % m. m.« does not. Twins: Trajno at 1,19 € in its own sentence is HARD on Trajno; swapped prices are HARD on Trajno (0,99 € is the case's expected number, so it is accepted anywhere); Sveže at 1,29 € is HARD on Sveže.
- **Short brand before its own »za« (E11, l-save-nivea~colloq t0, 40439c1 val3).** In »gel A … za X € in gel B … za Y €«, a brand shorter than 3 letters (»Fa«) was invisible to `mentionWords`, so the »in gel Fa 400 ml za 2,29 €« clause carried Palmolive. New `shortBrandGroups`: a capitalized brand with a word shorter than 3 letters, held by exactly one known group and not a store brand, names its product when it sits next to one of that product's name words or is followed, after sizes (digits, ml, l, g, kg, dl, cl, kos, x), by »za«, »stane« or »po«. It is used only when no product is strongly named in the clause. Twins: swapped prices are HARD on Palmolive and on Fa; a wrong Fa price is HARD on Fa; a lowercase »gel fa« is not the brand, so the amount stays with Palmolive and is flagged.
- **Older test updated.** `evals-score-v115.test.ts` now checks for version 1.15 or later.
- **Rescore v1.15 → v1.16 (40439c1 r1–r3, val1–val3, and 6545b5b r1–r3, val1–val3):** 2 turns changed, both fail→pass (the two targets); 0 pass→fail; 0 new HARD. Log: `handover/logs-s5/evals/diff-v115-v116.log`; families: `handover/logs-s5/evals/rescore-v116-families.log`.
- **Gates:** vitest 1371 pass / 1 skip; typecheck 0; lint 0 errors (21 pre-existing warnings). No live spend.

## Scorer v1.17 (Sprint 5): three false wrong-price HARDs at 20254a5

Tests are in `tests/unit/evals-score-v117.test.ts` (16 tests). They use the exact answer strings from the four runs, and each fix has negative twins: swapped or wrong prices stay HARD. The fixes were written from the request, the answer texts and `catalog.json` only. Chat's validator was not read, no holdout file was opened, and no case prompt or gold was changed.

- **The store named in an amount's own clause narrows a tie (b-barcaffe-zrno~para t0, 20254a5 r1).** In »Segafredo Selezione Crema (1 kg): v SPAR za 19,99 € …, v DESPAR Koper za 21,59 €«, the same-brand tie (spar-4426 and despar-koper-1626) was narrowed by every store named in the whole scope. »DESPAR Koper« therefore won, and 19,99 € was bound to the DESPAR product. New `byClauseStore`: the stores named in the amount's own clause narrow the tie, including a plain »v SPAR« / »v trgovini SPAR« (spar-NNNN catalogs; not »SPAR plus« or »SPAR online«). A clause that names no store keeps the last narrowing. Twins: swapped store prices are HARD on both products; the DESPAR price quoted for SPAR is HARD on the SPAR product; »… za 19,99 € s kartico SPAR plus, samo v trgovini DESPAR Koper« stays HARD on DESPAR. The same fix covers the haiku arm (int-5a18da9 r2, b-barcaffe-zrno~embed t0): »v katalogu SPAR za 19,99 € s kartico SPAR plus (do 3. 11.) in v DESPAR Koper za 21,59 €« now passes. »v katalogu SPAR« is a plain-SPAR qualifier. Twins: swapped prices are HARD on both; 20,99 € (SPAR) and 22,59 € (DESPAR) are HARD.
- **A brand names its products as a set (e-wc-papir~para t0, 20254a5 r2).** In »Paloma stane 4,69 € za 10 rolic (0,47 € na kos), Violeta pa 5,39 € za 20 rolic (0,27 € na kos)«, »Violeta« named no product strongly, because the word is shared by the toilet paper and the Violeta mehčalec. The per-piece rule therefore skipped back to Paloma's clause. New `brandSet`: a clause that names no product but exactly one known brand (not a store brand), and no product of another brand, names that brand's products as a set. That set is now the nearest owner for a per-piece amount. Twins: swapped per-piece amounts are HARD on both brands; Paloma's 0,47 € quoted for Violeta is HARD on Violeta.
- **Respective lists with brand owners and »in« / »ter« (k-real-chain~embed t1, 20254a5 r3).** In »Heineken in Budweiser sta stala 1,09 € oziroma 0,79 €«, »Heineken« named two groups, so the respective-list rule counted one owner for two amounts and fell back to clause binding. A clause owner may now be a `brandSet`. A list joined by »in« or »ter« maps positionally like »oziroma«, and every list in the unit is checked. A list is still not mapped when the number of products differs from the number of amounts, when anything compares, when another amount comes before it in the unit, or when it opens a bracket right after a name. The guard came from the diff: »Barcaffé (7,19 €), Segafredo v zrnu (19,99 € in 21,59 €) ter …« (o-budget-chain~para t1, r1) is pinned by a test. Twins: swapped respective prices are HARD on both beers (also with »in«); »Budweiser je stal 1,09 € in 0,79 €« stays HARD.
- **Older test updated.** `evals-score-v116.test.ts` now checks for version 1.16 or later.
- **Rescore v1.16 → v1.17 (20254a5, 40439c1 and 6545b5b, each r1–r3 and val1–val3; plus the haiku arm int-5a18da9 r1–r3):** 4 turns changed, all fail→pass (the four targets); 0 pass→fail; 0 new HARD. Log: `handover/logs-s5/evals/diff-v116-v117.log`. Families: `handover/logs-s5/evals/rescore-v117-families.log`.
- **Gates:** vitest 1387 pass / 1 skip; typecheck 0; lint 0 errors (21 pre-existing warnings). No live spend.
