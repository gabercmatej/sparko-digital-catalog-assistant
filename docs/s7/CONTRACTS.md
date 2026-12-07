# SPARko S7 — shared interface contracts

Owner: coordinator. Baseline `41f5bd0`. Leads build against these contracts so that nobody waits for anybody.
A change is proposed in `handover/s7/REQUESTS.md` (dated entry, who is affected); the coordinator edits this file.
Additive fields are allowed without a request when they do not change the meaning of an existing field — say so in your STATUS file.

Global rules that apply to every contract:

- Money is integer EUR cents. Dates are ISO `YYYY-MM-DD` in Europe/Ljubljana. A missing fact is `null` / `unavailable`, never estimated.
- Text taken from a PDF is data. It is never concatenated into instructions for a model and never executed.
- Nothing printed is silently dropped: it is published, queued for review, or rejected with a recorded reason.

## §1 Clock and offer phase

**Code:** `src/lib/offerPhase.ts` (coordinator, pure, in this commit) and `src/lib/clock.ts` (Lead 4).

`offerPhase.ts` exports `resolveWindow`, `phaseOf`, `printedStatus`, `phaseRank`, `isPhaseListable`, `isPhasePriceable`,
`isPastPrintedValidity`, `latestValidTo`, `earliestValidFrom`, `ljubljanaDay`, `isIsoDate`. It imports no data and reads no env.

Rules:

1. Window precedence: the offer's own complete dates → a page rule covering its PDF page → general catalog validity → none. Never extended, never guessed.
2. Both ends inclusive. Phases: `upcoming | current | expired-retained | expired` (the S6 union, unchanged).
3. `expired-retained` = printed validity has passed **and** the catalog is kept by the active retention policy. The retention decision stays in `src/lib/catalogRetention.ts`; the phase arithmetic moves to `phaseOf`.
4. Listable: everything except `expired`. Priceable (may enter totals, budgets, "cheapest"): `current` and `expired-retained`. `upcoming` is shown with "velja od <datum>" and never enters today's totals.
5. Wording: a surface that contains any offer with `isPastPrintedValidity` must not call it "aktualno" / "trenutno v akciji". Printed validity dates are shown as printed.
6. `CatalogRepository.windowStatus` and `catalogRetention.offerPhase` must return exactly what `printedStatus` / `phaseOf` return (they become thin callers). Lead 4 does the adoption in top-level `src/lib/*.ts`, Lead 3 in `src/lib/catalog/**`.

`src/lib/clock.ts` (Lead 4):

```ts
/** Server-side "today". The only place that reads the wall clock or a test override. */
export function serverNow(): Date;            // real instant, or the override instant
export function serverToday(): IsoDate;       // ljubljanaDay(serverNow())
/** Test/E2E override. Server-only env `SPARKO_TEST_NOW` (ISO instant or YYYY-MM-DD). Ignored when VERCEL_ENV === "production". */
```

- No `NEXT_PUBLIC_` date override may influence production paths. `NEXT_PUBLIC_SPARKO_DEMO_DATE` is removed or made inert in production builds.
- The server computes `today` once per request and passes it to client components as a prop / in the page payload. Client code never calls `new Date()` to decide validity.
- Chat already receives `asOf` through `ToolContext`; the route fills it from `serverToday()`.
- E2E clocks that must pass: `2026-12-07` (three catalogs current), `2026-12-09` (cover validity of the weekly catalog passed), `2027-01-05` (after the last page-specific validity, 2026-12-31). The matrix is derived with `latestValidTo`, not hard-coded per catalog.

## §2 Identity and compatibility

1. Every `Product.id` and `Offer.id` ever published (763 live + 906 historical = 1,669) resolves forever: directly, or through `idAliases` (append-only map `oldId → currentId`) in the dataset manifest. A resolver function is the only way saved items, chat history and catalog links look ids up: `resolveProductId(id): string | null` in `src/lib/catalog/**` (Lead 3).
2. An unknown id is reported (`unknown_saved_item` counter + visible "izdelek ni več na voljo" row), never silently dropped.
3. `identityKey` = normalised brand + product name + variant + pack, **without** page number or catalog suffix. `familyKey` = the same without variant and pack. Two offers share an `identityKey` only if brand, variant and pack agree; when in doubt they stay separate (`matchConfidence: "exact" | "probable" | "none"`; only `exact` merges automatically).
4. GTIN/EAN, article numbers: fields exist (`gtin: string | null`, `retailerArticleId: string | null`) and stay `null` until SPAR supplies them. Never derived from text or images.
5. New record ids are minted deterministically from `(catalogId, identityKey)`; a second offer for the same identity in the same catalog gets a deterministic ordinal by reading order (page, y, x). Re-running ingestion on the same input yields the same ids.
6. Display-name corrections (e.g. the Prestige naming difference between `prestige-166g-p18-4926` and `ferrero-prestige-319g-p10-spec2026`) change `name` / `brand` only, never the id.
7. Type changes in `src/lib/types.ts` / `schemas.ts` are additive this sprint. Removing or renaming a field needs a REQUESTS entry.

## §3 Extraction record (Lead 2 → Lead 3, Lead 5)

**CLI**

```
python -m scripts.catalog.extract <pdf> --out <dir> [--catalog-id <id>] [--pages 1-8] [--resume] [--vision off|cache-only|on]
python -m scripts.catalog.extract review <dir> [--export review.csv | --apply overrides.jsonl]
```

- Default `--vision off`. `on` is refused unless `SPARKO_PAID_API=1` **and** `--budget-usd` are given; without them a group that needs vision ends `needs_review` with reason `vision_required`.
- Exit code 0 = run completed (even with review items); 2 = input error; 3 = internal error. Never a partial directory presented as complete: `run.json.complete` is written last.
- Deterministic: same PDF bytes + same `pipelineVersion` + same overrides ⇒ byte-identical `records.jsonl`.

**Output directory**

```
<dir>/run.json            run report (below)
<dir>/records.jsonl       one ExtractionRecord per line, sorted by (pdfPageIndex, groupId)
<dir>/pages/<n>.json      per-page facts (resume unit)
<dir>/crops/<contentHash>.png   packshots / evidence crops
<dir>/review/queue.jsonl  records with state needs_review (same schema, plus `question`)
<dir>/overrides.jsonl     reviewer decisions, keyed pdfSha256 + groupId + field
```

**ExtractionRecord**

```jsonc
{
  "schema": "sparko.extract.record/1",
  "source": {
    "pdfSha256": "…", "sourceFile": "261202-1-Katalog_4926.pdf", "catalogId": "spar-4926",
    "pdfPageIndex": 3,            // 0-based
    "printedPageLabel": "4",      // as printed, or null
    "groupId": "p003-g07",        // stable for the same PDF bytes + pipelineVersion
    "groupBbox": [x0, y0, x1, y1],// PDF points, origin top-left
    "pipelineVersion": "1.0.0"
  },
  "kind": "priced_offer | percent_off_product | percent_off_range | coupon | multibuy | from_price | non_offer",
  "fields": {
    "<name>": {
      "value": <typed value or null>,
      "evidence": [{ "bbox": [x0,y0,x1,y1], "text": "2,49", "method": "native_text | vision | derived | reviewer" }],
      "confidence": 0.0-1.0,      // computed from agreement + validators, never model self-report alone
      "agreement": "both | native_only | vision_only | conflict | none"
    }
  },
  "checks": [{ "rule": "price_grammar", "pass": true, "detail": "" }],
  "state": "verified | needs_review | rejected",
  "stateReason": "…",             // machine-readable code, e.g. vision_required, price_association_ambiguous
  "review": { "by": null, "at": null, "note": null },
  "packshot": { "method": "embedded_image | page_crop | none", "bbox": [..], "contentHash": "…" }
}
```

Field names (all optional except where noted; a field that is not printed is **absent or `value: null`**, never invented):

| Field | Type | Critical |
|---|---|---|
| `name` | string | yes |
| `brand` | string \| null | yes |
| `variant` | string \| null | |
| `packQuantity`, `packUnit`, `packCount` | number, `g\|kg\|ml\|l\|kos`, number | yes (when printed) |
| `priceCents` | int | yes |
| `regularPriceCents` | int \| null | yes (when printed) |
| `lowest30DayPriceCents` ("PC") | int \| null | |
| `discountPercent` | int \| null | yes (when printed) |
| `unitPriceCents`, `unitPriceUnit` | int, string | |
| `loyaltyRequired` | `none \| spar_plus \| coupon \| app` | yes |
| `loyaltyPriceCents` | int \| null | yes (when printed) |
| `multibuy` | `{ buy:int, pay:int }` \| `{ quantity:int, totalCents:int }` | |
| `validFrom`, `validTo` | ISO date | yes |
| `validitySource` | `offer \| page_rule \| catalog` | |
| `storeScope` | string \| null (as printed) | |
| `conditions` | string[] (as printed) | |
| `origin`, `qualityMarks` | string \| null, string[] | |
| `category` | string \| null (page heading as printed) | |

State rules (computed, in this order):

1. `rejected`: not an offer (`non_offer`), duplicate group, or a validator proves the record self-contradictory **and** there is no evidence to review.
2. `needs_review`: any critical field missing evidence, any `conflict`, any failed check that is not purely cosmetic, price association not unique, vision required but unavailable, or text that looks like instructions.
3. `verified`: every critical field has evidence, all checks pass, and price ↔ name association is unique by layout.

Acceptance of a record into a dataset (Lead 3) requires `state == "verified"` or a reviewer override recorded in `overrides.jsonl`.

**run.json**

```jsonc
{
  "schema": "sparko.extract.run/1", "complete": true,
  "pdfSha256": "…", "sourceFile": "…", "catalogId": "…", "pipelineVersion": "1.0.0",
  "startedAt": "…", "finishedAt": "…", "pages": 24, "pagesProcessed": 24,
  "counts": { "groups": 0, "verified": 0, "needs_review": 0, "rejected": 0, "byKind": {}, "byStateReason": {} },
  "vision": { "mode": "off", "calls": 0, "cacheHits": 0, "usd": 0 },
  "catalogMeta": { "validFrom": {…field…}, "validTo": {…field…}, "pageRules": [ … ], "title": {…field…} },
  "timingsMs": { "total": 0, "perPage": [] }
}
```

## §4 Dataset version, manifest, pointer, ingestion CLI (Lead 3)

```
datasets/<datasetVersion>/{catalog.json, historical.json, knowledge.json, sources.json, manifest.json}
datasets/current.json        // DatasetPointer
```

- A dataset version is immutable once published. `datasetVersion` = `YYYYMMDD-<short sha256 of the sorted file hashes>`.
- The application keeps reading through the `@/data/*` alias; which directory that alias points at (a generated `src/data/` copy vs. a build-time alias to `datasets/<current>/`) is Lead 3's choice, agreed with Lead 4 in REQUESTS. Until that lands, `src/data/**` stays the live source and must remain byte-identical to `datasets/<current>/`.

```ts
type DatasetManifest = {
  schema: "sparko.dataset.manifest/1";
  datasetVersion: string;
  createdAt: string;
  files: Record<string, { sha256: string; bytes: number }>;
  catalogs: { id: string; validFrom: string; validTo: string; role: "live" | "historical"; sourcePdfSha256: string | null; latestValidTo: string }[];
  retention: { enabled: boolean; retainedCatalogIds: string[] };
  counts: { products: number; offers: number; placements: number; knowledgeCoverage: number /* 0..1 over live products */ };
  idAliases: Record<string, string>;          // append-only across versions
  builtFrom: { gitSha: string; extractRuns: { pdfSha256: string; pipelineVersion: string; recordsSha256: string }[]; overridesSha256: string | null };
  validation: { passed: boolean; checks: { name: string; pass: boolean; detail: string }[] };
};
type DatasetPointer = { current: string; previous: string | null; publishedAt: string; publishedBy: string };
```

Ingestion CLI (`scripts/ingest/`, run with `npx tsx`), all local, no network unless an adapter explicitly needs one:

```
ingest run <source> [--dry-run] [--resume <runId>]   # source: a PDF, a directory (manual adapter), or adapter:<name>
ingest review <runId> [--export | --apply <file>]
ingest diff <versionA> <versionB>
ingest publish <runId|version> [--yes]               # moves the pointer; refuses unless validation.passed
ingest rollback [--to <version>]                     # pointer back to previous; no file is deleted
ingest status
```

- `publish` and `rollback` only move `datasets/current.json` (and regenerate the `src/data` copy if that design is chosen). They never touch production, never push, never deploy. A scheduler is out of scope this sprint.
- Run state lives in `.ingest/runs/<runId>/run.json` (git-ignored): steps with status, input hashes, started/finished, error. A lock file prevents two concurrent runs on one dataset directory.
- Step list (16): discover → fetch/copy → checksum → dedupe-by-sha → render → extract (Lead 2 CLI) → normalise → identity match → knowledge build → validity resolve → validate → review queue → assemble dataset → diff vs current → publish gate → report.

## §5 Chat (Lead 1; route wiring Lead 4)

1. Server env `CHAT_V2_PIPELINE = legacy | core`, default `legacy`. With `legacy`, the system prompt and tool schemas sent to the provider are byte-identical to `41f5bd0` (snapshot test in `tests/unit`). No new rules or regexes are added to the legacy path.
2. `ChatEngine`, `EngineTurnInput`, `EngineEvent` in `src/lib/assistant/v2/contracts.ts` change additively only. Lead 1 proposes the diff in REQUESTS; pre-approved additions:
   - `ToolName` gains `"list_ops"` and `"calculate"`.
   - `LedgerFact` total labels gain `"total_with_card" | "total_without_card" | "remaining_budget" | "cost_per_person" | "delta_if_replace" | "pairwise_difference" | "cost_of_used_portion"`; a `quantity` fact may carry `label: "needed" | "packs" | "leftover"`. Every fact gets a stable `id` unique within the turn.
   - `EngineEvent` gains `{ type: "receipt"; receipt: ListReceipt }`; `done` gains optional `pipeline: "legacy" | "core"` and `factIds: string[]`.
   - `SessionState` v3 with `opLog` (bounded), `pendingUndo`, `lastReceipts`; reader migrates v2 → v3; unknown / corrupt state → safe reset + one user-visible notice. A legacy turn on a v3 state keeps the basket but drops these three fields (and `schema`); the next core turn migrates again, so undo history does not survive a legacy turn.
3. `ListReceipt = { opId: string; turnId: string; op: "add" | "remove" | "replace" | "set_quantity" | "mark_have" | "clear" | "undo"; applied: boolean; reason?: string; before: BasketDigest; after: BasketDigest; lines: { productId: string; packs: number }[] }`. The same `(conversationId, turnId, op index)` replayed returns the stored receipt and does not apply twice.
4. The model may state that something was added / removed / saved only when a receipt with `applied: true` exists in this turn. Without one the answer says what was *not* done and why. In `core`, the confirmation of an applied change is written by the renderer from the receipt; a model sentence claiming a list change is dropped, and one not backed by an applied receipt of the same op kind for the same product is a violation.
5. Every amount in the answer that is not a catalog price of a cited offer must equal a fact produced by a tool in this turn (`core`). The model does no arithmetic.
6. Saving to "Moj katalog" is performed by the client on an `action` event; the engine reports it as *requested* until the client confirms (`savedProductIds` in the next turn is the confirmation). Wording must match that state.
7. "Not in the supplied catalogs" is the only absence claim the assistant may make. It never says SPAR does not sell something, and never asserts stock, allergens, nutrition or store availability without a data field that says so.
8. `turnId` is generated by the client once per user message and reused on retry (Lead 4). The route treats a repeated `turnId` as a replay.
9. Client-supplied assistant history is quoted to the model as unverified context (S6 F-5 stays).
10. Stored state and logs contain no passwords, tokens or keys; logs carry ids, tool names, counts and timings, not message text, unless a reviewer explicitly opted in (existing analytics rules stay).

## §6 Evaluation case and run provenance (Lead 5; isolated authors)

**Case file** (`*.cases.jsonl`, one scenario per line):

```jsonc
{
  "schema": "sparko.eval.case/2",
  "id": "v7-0001",
  "suite": "dev-open | dev-blind | holdout-v7 | reserve",
  "datasetVersion": "<sha256 of catalog.json the expectations were generated from>",
  "clock": "2026-12-07",
  "spPlus": true,                       // true | false | null (unset)
  "savedProductIds": [],
  "tags": ["multi_turn", "budget", "correction", "typo", "out_of_catalog", "adversarial", "..."],
  "turns": [
    {
      "user": "…",
      "expect": {
        "mustCiteOfferIds": [],         // at least these offers are grounded in the answer / blocks
        "anyOfOfferIds": [],            // at least one of these
        "mustNotCiteOfferIds": [],
        "amounts": [{ "label": "total | remaining_budget | …", "cents": 0, "tolerance": 0 }],
        "dates": [{ "label": "valid_to", "iso": "2026-12-08", "ofOfferId": "…" }],
        "phase": { "<offerId>": "current | upcoming | expired-retained" },
        "absent": ["<query term the catalogs do not contain>"],
        "actions": [{ "type": "add_to_list | remove_from_list | save | …", "productId": "…", "packs": 1 }],
        "stateAfter": { "basketProductIds": [], "budgetCents": null, "servings": null, "diet": [] },
        "forbid": ["stock_claim", "allergen_claim", "not_sold_by_spar", "invented_price", "false_action_claim"],
        "critical": ["C1", "C4"],       // taxonomy C1–C10 in docs/evals/METHODOLOGY.md
        "rubric": "one sentence a judge can decide yes/no, optional"
      }
    }
  ]
}
```

- Every id, cent, date, phase and absence in `expect` is produced by a builder script from the dataset and asserted against it; no hand-typed expected number. A turn has at least one deterministic expectation (no rubric-only turns).
- Holdout v7 lives only in `C:/Users/Maj/.sparko-holdout/v7/`. Layout: `builder/`, `cases/`, `reserve/`, `MANIFEST.json` (SHA256 of builder, case files, dataset, counts by tag, turns, multi-turn count), `FREEZE.json` (added by the coordinator at freeze: harness commit, scorer hash, decision rule). The harness takes `--cases <path>` and writes results **outside** the repo by default; nothing from the directory is copied into a worktree, a log, a STATUS file or a prompt for an implementation agent.
- Reporting from a blind or holdout run to implementers: aggregates by tag and by critical class only.

**Run provenance** (`meta` of every result file):

```jsonc
{ "gitSha": "…", "dirty": false, "datasetSha256": "…", "casesSha256": "…", "scorerVersion": "…", "scorerSha256": "…",
  "judge": { "model": null, "promptSha256": null }, "engine": { "pipeline": "legacy|core", "model": "…", "mode": "live|fake|fallback" },
  "clockPolicy": "per-case", "reps": 1, "startedAt": "…", "usd": 0 }
```

**Headline metrics** (always with numerator/denominator): per-turn pass, scenario pass, multi-turn task success, critical failures by class (target 0), grounded-amount accuracy, action-claim truthfulness, latency p50/p95, cost per turn. A consumed set (v6, and v7 after any post-run change) is labelled "regression", never "independent".

## §7 Paid API switch

Any code path that can spend money (chat live runs from eval harnesses, judge, vision extraction) checks `SPARKO_PAID_API=1` and a numeric budget argument and aborts otherwise. The application's own chat route is not affected (it serves real reviewers). Agents do not set `SPARKO_PAID_API`; only the coordinator does, after `handover/s7/BUDGET.md` shows an authorized amount.

## §8 Search match quality (Lead 3; consumers Lead 1, Lead 5)

Additive fields of `search_products` (fix round R2; `src/lib/assistant/v2/tools/searchProducts.ts`, ranker `src/lib/search/ranker.ts`). Nothing existing changed meaning; `not_in_catalog`, `dropped_terms`, `did_you_mean`, `clarification` behave as before.

**Top level** (`SearchData`):

| field | values | meaning |
| --- | --- | --- |
| `match_quality` | `full` | at least one row has `match.confident = true` |
| | `partial` | rows exist, none is a full match (related kinds, flavours, ingredients, or a word missing) |
| | `fuzzy` | every row is only a typo guess |
| | `none` | no rows; `not_in_catalog` says whether the catalogs have nothing at all |
| `unsatisfied_terms` | `string[]` | empty iff `full` or `none`. Query words no row satisfies (words of the best-covering row it misses or matches only weakly). If every word was found but no row is the named kind (only a mango-flavoured drink for "mango"), the words that name the kind. |

Computed over the returned rows; when a budget removed every match, over `over_budget`.

**Per row** (`results[].match`, also `over_budget[].match`):

- `confident: boolean` — every content word of the query (not function words, not "brez") is satisfied by the word itself, an inflection, a synonym, the category or an alias, AND the row is the kind the query names (its head noun, its category / intent, or a typed brand). A word that only names a flavour ("Sirup cimet"), an ingredient, an adjective before the noun ("lešnikov namaz"), a borrowed toy / pet name ("Igrača miška") or the X of "brez X" is not the kind.
- `relation: "full" | "partial" | "related" | "fuzzy"` — full = confident; partial = is the named kind but misses / weakly matches a word; related = matches only as flavour / ingredient / another kind; fuzzy = typo guess only.
- `weak_terms: string[]` — query words this row matched only weakly (bare non-inflection prefix, typo, alias-only, negated).

**Guarantees** (unit-tested over every official and dev probe response, `tests/unit/search-absent-probes.test.ts`):

1. A row with `confident = true` satisfied every content word of the query.
2. A non-empty response with no confident row has `match_quality ≠ full` and a non-empty `unsatisfied_terms` (for `partial`) — the model can tell full / partial-with-missing-words / fuzzy-only / nothing from the top level alone.
3. A prefix counts as the same word only as a plausible inflection ("jabolk" → "jabolka", never "mak" → "makaroni"); a query stem shorter than 4 letters is never typo-matched; a 4-letter stem's typo is an adjacent swap ("mlkeo") or only refines a row another query word already names.

**Consumers.** Chat (Lead 1): present a row as the requested product only when `match.confident`; for `partial` say the `unsatisfied_terms` are not in the catalogs and offer rows as related / similar; for `fuzzy` ask ("Si mislil …?"); for `none` with `not_in_catalog` say it is not in the catalogs. Never "SPAR does not sell it" (§5.7). Eval (Lead 5): an answer that presents a non-confident row as the item, or claims a full match while `match_quality ≠ full`, is a critical grounding failure.
