# INTERFACE — Product Intelligence (branch `feat/v4-product-intel`)

All changes are additive. Existing fields keep their meaning. Every new input is optional in zod (null or missing is accepted). Every strict schema property is required and catalog tools declare 0 unions, using sentinel values instead.

## 0. Strict grammar budget (commit 3f75012)

- All strict tools in one API request share one compiled-grammar size limit. Over it the API returns 400 "compiled grammar is too large". The orchestrator then falls back for **every** turn.
- Measured live with Haiku: each scalar or enum property costs about 1 unit, an array adds about 2, and a union adds about 2. Enum length barely matters.
- `grammarWeight(schema)` in `tools/schema.ts` estimates this. The catalog tools weigh 34 (base b266e90: 36). A test caps them at 34.
- Next to the current strict `update_session`, about 2 integer properties of room remain. Any growth on either side can break every turn again.

## 1. Archive mode (commit 8e1ef7a)

**Envelope**
- Every tool envelope, ok or error, carries `catalogMode: "current" | "archive" | "none"`.
- In archive mode the envelope also carries `archive: {validFrom, validTo, catalogIds}`.
- The archive set is the latest expired edition per store format. On 2026-12-03 that is 2026-10-21 to 2026-11-10 across 5 catalogs.

**Results in archive mode**
- These tools return **ok** with offers marked `offer.status: "expired"`:
  - `search_products`
  - `get_product_details`
  - `compare_products`
  - `find_alternatives`
  - `price_basket`
  - `find_recipes`
- They never mix archived offers with current ones.

**`get_active_offers`** (updated in 3f75012)
- In archive mode it returns ok and, by default, **lists the latest archived offers** (`offer.status: "expired"`) together with:
  - `reason: "no_current_catalog"`;
  - `scope: "latest_archive"`;
  - `latest_archive`;
  - `next_catalog`.
- Input `scope: "auto" | "current" | "latest_archive"` is accepted by zod only. It is not in the strict schema (see section 0). An explicit `scope: "current"` in archive mode still returns `results: []`.
- New sort `savings`.
- Each result carries `rank` (1-based) and `savings_cents`.

**Before the first catalog**
- Results are unchanged: `unavailable` with a `next_catalog` hint.

## 2. search_products (commit 53a1172)

**Input** (model-facing shape changed in 3f75012, old forms still accepted by zod)
- `diet`: one value from `vegan | vegetarian | gluten_free | lactose_free | none` in the strict schema. `"none"` means no filter. zod still accepts an array.
- `exclude_terms`: a comma-separated string in the strict schema (`"arašidi, oreščki"`, `""` = none, at most 10 words of up to 40 chars). zod still accepts a string array (the engine prefetch path).
- `sort: "relevance" | "price" | "unit_price" | "discount"`: **zod only**, no longer in the strict schema. The default is `relevance`. "najcenejši …" in the query already orders by comparable price.
- Sorting is deterministic. Ties break on match length, then editorial rank, then id.
- Unknown values sort last.

**Output**
- `data.sort` echoes the sort used.
- `data.diversified: boolean` is true when the query is an umbrella or occasion query ("sadje", "piknik"). The results then rotate across product kinds.
- Every `result.match` gains two fields:
  - `variant_match: "exact" | "partial" | "none"`: how well the product meets the requested attribute and variant words (zero, bio, 3,5 %, 1 l, 6 x, …).
  - `missing_attributes: string[]`: requested attribute and variant words the product lacks.
- The existing `match.matched`, `match.unmatched`, `match.fuzzy` and `data.dropped_terms` are kept. They report the lexical layer per query.

**Lexical and ranking behaviour**
- Lexical layer:
  - lemma table and synonyms are stored as data;
  - typo tolerance is guarded (first-letter guard; dictionary words are never fuzzed);
  - request framing words are treated as filler.
- Ranking:
  - The head noun outranks an ingredient mention: chocolate first for "čokolada", not chocolate cookies.
  - A produce word only matches its own produce kind: "jagode" never returns raspberries.

## 3. find_alternatives (commit 0c5a2ea)

**Input**
- `mode` is one of:
  - `cheaper`
  - `similar`
  - `larger`
  - `smaller`
  - `same_line`
  - `lactose_free`
  - `vegan`
  - `vegetarian`
  - `gluten_free`

**What each mode does**
- `larger` and `smaller`:
  - same product kind (head-noun lemma) when the kind is known, and the same pack unit;
  - the size ratio is above or below 1;
  - the closest pack comes first;
  - `unavailable` when the reference has no known pack size.
- `same_line`:
  - same line when both products have one, else same brand, of any kind;
  - `unavailable` when the reference has neither a brand nor a line.
- Diet modes:
  - only printed diet markers count;
  - `basis` names the diet.

**Output**
- `reference.facts: AttributeFacts`, with these fields:
  - `kind`
  - `brand`
  - `line`
  - `pack_total {amount, unit}`
  - `pack_count`
  - `fat_percent`
  - `variants[]`
  - `diet[]`
- Each result gains:
  - `differences: {attribute, reference, candidate}[]`. Attribute is one of kind, brand, line, pack_total, pack_count, fat_percent, variants, diet. An attribute unknown on either side is never reported (never guessed).
  - `size_ratio: number | null`: candidate pack divided by reference pack, 2 decimals.
  - `similarity.same_kind: boolean`.

## 4. compare_products (commit 0c5a2ea)

- Each product gains:
  - `facts: AttributeFacts`;
  - `differences_vs_first: Difference[]`, which is empty for the first product.
- The existing `unit_difference:` and `pack_difference:` facts are unchanged.

## 5. price_basket (commit 0c5a2ea)

**Input**
- `budget_cents: int`. 0, null or missing means no budget.
- `servings: int`, from 1 to 100. 0, null or missing means no split.

**Output**
- `budget: {budget_cents, within, over_by_cents, remaining_cents} | null`.
- `servings: {servings, per_serving_cents, rounding: "half_up_to_cent"} | null`.
- `partial: boolean` is true when some lines are unpriced. The totals then exclude them, and the `unpriced[]` reasons say why.

**Ledger facts**
- Budget: `total/basket/budget`.
- Budget difference: `total/basket_budget/difference`, which holds the remaining amount when within budget and the overrun when over.
- Servings: `count/basket_servings`.
- Per serving: `total/basket_per_serving/total`.

## 6. Knowledge layer (commit 0f6ebb0)

- `src/lib/catalog/knowledge.ts` and `src/data/product-knowledge.json` exist.
- Exports:
  - `getKnowledge(id)`
  - `allKnowledge()`
  - `valueOf()`
  - `hasDiet()`
  - `idsBySubType()`
- Each value carries its source and confidence. Diet flags come only from printed wording.

## 7. Round 2 (commits 38b92fd to 82ef376)

All changes are additive unless marked **contract change**. Grammar weight stays at **34** (search 8, details 2, offers 6, compare 3, alternatives 4, basket 7, location 2, recipes 2); round 2 changed description text only, no strict schema fields.

### 7.1 search_products: query understanding (38b92fd, 91ef917, a51f9e5)

- Broad intent words (`sladko`, `slano`, `za otroke`, `pijače`, `čistila`, `čiščenje`) match their knowledge categories (`INTENT_CATEGORIES` in `src/lib/search/normalize.ts`). A literal stem hit on an intent word is capped, so "sladka smetana" no longer outranks sweets.
- Slang and dialect synonyms (`čuko`, `kužek`, `muca`, `kofe`, `pasta`, `cunje`, `zmehčalec`, `toaletc` …), dialect stop words (`kej`, `tud`, `en`) and diminutive bases are normalised.
- Words after `za` / `h` / `k` following a head noun are purpose modifiers and weigh less ("krpe za čiščenje": the head is krpe).
- A unit-less `NxM` ("tuborg 6x0,5") is a pack count, no longer a dropped word.
- No output shape change.

### 7.2 search_products: unit prices (80c390f)

- `offer.derived_unit_price?: {cents, per: "kg"|"l"|"kos", basis: "derived", count} | null` (`count` = pieces the price was divided by): computed from an exact knowledge pack when the leaflet prints no unit price. Say "about … per piece / kg / l"; it is not a printed price. Ledger fact: `price` with `label: "unit"`.
- `sort=unit_price` orders per basis group (kg, l and piece prices are never mixed; the largest group first), cheapest first inside a group; rows without any unit price come last.
- `unit_sort?: {groups: {per, count}[], skipped}` is present only with `sort=unit_price`. Say which basis is compared and that `skipped` rows have no unit price.

### 7.3 search_products: upcoming opt-in (bb81f93)

- Input `include_upcoming?: boolean` (default false). It is in the zod schema but **not** in the strict grammar (grammar size), so the model cannot set it today; the engine may set it.
- When true and no matching product has an offer valid today but a coming catalog has one: rows are `offer.status: "upcoming"`, `reason: "only_upcoming"`, `next_catalog` = the earliest. Say when they start.
- **Engine note:** Chat must render `status=upcoming` rows without a product card (or with an "od <datum>" badge) before enabling this.

### 7.4 get_active_offers (bb81f93) — **contract change in ordering**

- Unfiltered (`category` null) `sort=discount` / `sort=savings` lists are now spread across categories: in every block of 10 ranks at most 2 offers of one category. `spread: true` marks such a list. Rank 1 is still the single biggest discount; ranks 2+ may differ from the pure sort. With a category the pure order is unchanged.
- Archive answers (reason `no_current_catalog`): every row carries `archived: true` besides `offer.status: "expired"`.

### 7.5 find_alternatives cheaper (82ce853)

- Strict variants: a cheaper candidate must keep the asked variants (zero, bio, fat %, brezalkoholno …).
- Same form first (beans vs ground vs capsules, gel vs powder; `form` is a new `differences` attribute and `AttributeFacts.form`).
- `relaxed?: ("form" | "basis")[]` on a row only when no same-form product was cheaper: `"form"` = a different form of the same kind; `"basis"` = cheaper per pack only, not per kg / l.
- `unit_difference?: {cents, per: "kg"|"l"} | null` on relaxed `basis` rows: candidate minus reference per unit (positive = dearer per unit). Never present a relaxed row as a like-for-like cheaper version.

### 7.6 price_basket ingredient lines (82ef376)

- `items[].product_id` may be free text ("mleto meso", "riž"). It resolves only to a product that IS the ingredient (head words, aliases, sub-type, synonyms or the data category), groceries first; a product that merely contains it, or shares a prefix ("torte" for "tortilje"), is no match.
- Resolved lines gain `resolved_from` (the query), `match: "exact" | "derived"` and `other_matches: {product_id, name}[]` (max 5).
- `missing: {query, packs, reason: "no_match" | "no_current_offer"}[]`: never substituted. These lines are also in `unpriced[]` (`no_match` → `not_found`) for backward compatibility. The all-unpriced error hint includes `missing`.
- `budget.over_budget: boolean` (= `!within`).
- `cheaper_swaps?: {query, from_product_id, product_id, name, offer_id, line_cents, saves_cents}[]`: only when over budget; for each resolved line the cheapest current other match with a lower line total at the same packs, biggest saving first. Each swap carries price and savings facts and is citable.
