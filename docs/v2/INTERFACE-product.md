# INTERFACE — Product Intelligence (branch `feat/v4-product-intel`)

All changes are additive. Existing fields keep their meaning. Every new input is optional in zod (null or missing is accepted). Every strict schema property is required and catalog tools declare 0 unions, using sentinel values instead.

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

**`get_active_offers`**
- In archive mode it returns ok with:
  - `results: []`;
  - `reason: "no_current_catalog"`;
  - `latest_archive`;
  - `next_catalog`.
- New input `scope: "current" | "latest_archive"`. `latest_archive` lists the archived offers.
- New sort `savings`.
- Each result carries `rank` (1-based) and `savings_cents`.

**Before the first catalog**
- Results are unchanged: `unavailable` with a `next_catalog` hint.

## 2. search_products (commit 53a1172)

**Input**
- `sort: "relevance" | "price" | "unit_price" | "discount"`. The default is `relevance`.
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
