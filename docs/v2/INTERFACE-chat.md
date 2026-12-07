# INTERFACE — Chat V2 engine (Lead 2, Chat Intelligence)

Branch `feat/v4-chat-intel`. This file describes what the V2 chat engine guarantees to the route, the client and the evals. The types live in `src/lib/assistant/v2/contracts.ts`. All changes there are additive.

## Entry point
`createV2Engine(opts).run(input: EngineTurnInput): AsyncIterable<EngineEvent>` (`src/lib/assistant/v2/engine.ts`).

- **Input:** `userId`, `conversationId`, `turnId`, `text`, `history` (text only), `spPlus`, plus the optional fields in `contracts.ts`. The `SessionState` is loaded and saved by the engine through the injected `SessionStore`, always keyed by the authenticated `userId` and `conversationId`.
- **API use:** the engine calls Anthropic only when `ANTHROPIC_API_KEY` is set. Otherwise it answers deterministically (`mode: "fallback"`).
- **Model:** set by `CHAT_V2_MODEL`. The default is in `v2/config.ts`.

## Events, in order
1. `status` (zero or more): short Slovenian progress text such as "Iščem v katalogih…". These are UI hints only and never part of the answer.
2. `text_delta` (zero or more): answer text. **Stream gate:** text is released only after the validator has checked it, so a delta is never retracted. On a repair or fallback the client receives only the final text.
3. `block` / `action`: product cards (`products` block) and chat actions.
4. `tool` (diagnostic): `name`, `ok`, `ms`.
5. Exactly one terminal event, either `done` or `error`.
   - `done.mode`: `live` or `fallback`.
   - `done.notice`: an optional user-facing notice.
   - `done.contextProductIds`: the products the answer is about, which are used for referents.
   - `done.usage`: tokens and cost.
   - `done.catalogMode` / `done.archive`: when no catalog is valid on the date, `catalogMode` is `"archive"` and `archive` is `{validFrom, validTo}` of the catalogs the answer draws on. The client shows one caption above that message's products.
   - `error.code`: `bad_request`, `rate_limited` or `server_error`.

## Guarantees
- **Prices:** every retail price, discount, validity date and "cheapest" claim in the text is checked against ledger facts from tool results in the same turn (`ledger.ts`, `validator.ts`). The validator binds each figure to the longest product name it overlaps. An unverifiable claim triggers one repair, then a deterministic fallback. Totals and budgets are checked against `price_basket` and budget facts and are bound to no single product.
- **Cards:** product cards always come from tool results. Deterministic follow-up cards (bigger pack, cheaper, compare, "pokaži še") are kept when the live answer shows none. A comparison shows a card for every compared product.
- **No silent substitution:** when the asked product is not on offer, the answer says so before it offers an alternative.
- **Limits** (`DEFAULT_BUDGET` in `v2/config.ts`): at most 6 model iterations, 12 tool calls and a 20 s deadline.
  - A `refusal`, `max_tokens`, `model_context_window_exceeded`, a timeout or an API error ends in the fallback answer.
  - These cases never produce an empty message or a partial claim.
- **Injection:** user text and catalog text are passed through `neutralize()` (`prompt.ts`). This removes `<kontekst>` / `</kontekst>` tags and the ⟦…⟧ answer directives.
  - This also covers tool results sent back to the model (since `e2fe8f3`), so a product name cannot inject `⟦save:…⟧` or close the context block.
  - The tool results remain valid JSON.
- **Language:** natural Slovenian.
  - The answer addresses the user as "ti".
  - Prices are written as `x,xx €` and dates as `d. m.`.
  - The answer comes first. Questions are asked rarely, with 2–3 suggestions.

## Conversation state (`state.ts`)
`interpretFollowUp(text, state)` → `FollowUp`; `applyFollowUp(state, fu)` → next state.

- **Referents:** ordinals ("drugi", "zadnji"), "ta / tega", names of shown products, and "pokaži še" (paging by `lastOffset`).
- **Constraint scope:** `FollowUp.newTopic` is added in `1678a6b`.
  - **Topic-scoped:** `budgetCents`, `servings`, `preferLargerPack`, `excludeProductIds` and `referents.focusProductId`.
    - These are cleared when the message names a product that is neither in `lastQuery` nor in a shown product's name, for example "Kaj pa kava?" after wines.
    - Constraints stated in the same message are applied after the reset, so "pa kava do 8 €" sets a budget of 8 €.
  - **User-scoped:** `diet`, `excludeTerms` and `banner`. These persist for the whole conversation.
  - The `shown` list is kept, so ordinals still resolve to the last cards on screen.
  - Each of these does **not** count as a new topic:
    - the first question of a conversation;
    - refinements such as "cenejše", "večje pakiranje" or "pokaži še";
    - references to something already shown ("ta", ordinals, a shown name);
    - meta words such as "akcija", "velja", "trgovina", "danes" or "kje".
- **Validity shortcut:** "do kdaj velja?" about the focused product is answered deterministically. If the message names another product ("do kdaj velja akcija za pivo?"), it is a new topic and goes through the normal search instead.
- **Cheaper:** "kaj cenejšega od kave?" anchors on the named product, not on earlier cards. "je kakšna cenejša možnost?" anchors on the focused or first shown product. Same-form products rank first.

## Tests
`env -u ANTHROPIC_API_KEY npx vitest run tests/unit/v2-*` runs offline. The validator false-positive / false-negative corpus is `tests/unit/v2-validator-corpus.test.ts`.

---

# Core pipeline (S7, Lead 1, branch `sprint7/chat`)

Everything above describes the **legacy** engine. It is frozen bug-for-bug: its system prompt and tool schemas are byte-identical to `41f5bd0` (`tests/unit/v2-core-legacy-snapshot.test.ts`).

## Selection
The server flag is `CHAT_V2_PIPELINE=legacy|core`, and the default is `legacy`. Only a trimmed, case-insensitive `core` selects the core pipeline (`core/flag.ts`).

The route must build the engine with `createChatEngine(opts, env = process.env)` from `@/lib/assistant/v2/pipeline`. This returns `createV2Engine` (legacy) or `createCoreEngine` (`core/engine.ts`) with the same `V2EngineOptions`.

Core adds these options:
- `maxIterations` (default 6)
- `timeoutMs` per model call (default 25 000)
- `retries` (default 2, exponential backoff on 408 / 409 / 429 / 5xx / 529 / connection errors / timeout)
- `sleep`
- `maxTokens` (default 1500)

`opts.routing` is ignored: core has no model router. It always uses `opts.model`, else `CHAT_V2_MODEL`, else Haiku 5.5.

## Turn
1. **Read state.** State v3 is read through `readStateV3`:
   - v2 state migrates;
   - a schema-invalid or corrupt value resets to empty state with **one** visible `done.notice` (`CORRUPT_STATE_NOTICE`).
2. **Model loop.** The model sees:
   - a short, principle-based Slovenian system prompt (`core/prompt.ts`, no keyword rules);
   - a state summary;
   - the user text;
   - client history, quoted as unverified context.

   It calls tools freely. There is **no intent router and no regex classification of the message**. The tools are:
   - the catalog tools, except `price_basket` / `update_session`;
   - `list_ops`;
   - `calculate`;
   - core `update_session`.

   Each tool result is returned with `facts: [{id, …}]`. Ids are `f1, f2, …`, stable and unique within the turn.
3. **Validate.** `validateAnswer` (`core/validator.ts`, no regex) checks every number in the answer against this turn's facts:
   - every money amount must equal a price / total fact or a user-stated amount;
   - after an aggregate word ("skupaj", "ostane", "na osebo", "razlika", "prihranek", …), the amount must be a `total` fact or a user amount;
   - every claimed list change ("dodal", "odstranil", "izpraznil", …) needs an `applied: true` receipt of that op kind.

   On a violation, the engine makes one repair call (`tool_choice: none`). Any sentence still violating after that is dropped. If no answer is left, the deterministic renderer (`core/renderer.ts`) writes it from receipts and calculations only.

   Review fixes (H2, H3, M5, L3; `tests/unit/v2-core-claims-money.test.ts`):
   - **List claims (H2):** a claimed change is checked per product and per op kind against this turn's `applied: true` receipts (`touched`: the receipt's `product_id` / `replaces_product_id`; `clear` / `undo` touch any product). The engine always drops the model's claim sentences and prepends the renderer's confirmations (`receiptConfirmations`, e.g. "Na seznam sem dodal: Maslo 250 g (1×)."). Refused receipts get no confirmation; the prompt asks the model to report them. If only claim sentences were dropped, the turn stays live and the renderer adds the list summary.
   - **Amounts (H3):** each money / percent amount, including number words next to a currency or percent unit ("dvanajst evrov"), must bind to the product it is written next to or to the result class of its aggregate word. A negative remainder needs over-budget wording. A user-stated number counts only as a budget or quantity, never as a price.
   - **Dates (M5):** a day-month date ("24. decembra") must be a validity date of a cited offer. "Current" wording ("je v akciji", "trenutno") about an upcoming offer is a violation.
   - **Absence (L3):** "ni v ponudbi (priloženih katalogov)" and "nimamo v katalogih" are allowed; "SPAR tega ne prodaja" / "Spar nima" stay forbidden.
4. **Commit.** State is committed with CAS (`SessionStore.put` with the version read). On a conflict, the engine re-reads, re-applies this turn's recorded ops / patches on the fresh state, and retries (≤ 3).
   - If the committed receipts differ from what the model saw, the answer is replaced by the renderer text (e.g. "Seznam sem dopolnil.").
   - If the commit fails three times, the answer is `COMMIT_FAILED_TEXT` and no receipts are emitted.
5. **Events.** The engine emits events in this order:
   1. `status`
   2. `tool`
   3. `text_delta` (the whole validated text; nothing is ever retracted)
   4. `block` (products, ≤ 8, only from offers seen this turn)
   5. `action` (`save`: a Moj katalog save is only *requested*, and the text says so)
   6. `receipt` (one per list op)
   7. `done`, with `pipeline: "core"` and `factIds` (the fact ids the validated answer cites)

   An uncaught error yields `error` / `server_error`. A null `client` (no key) yields a `fallback` with `NO_MODEL_NOTICE`.

## Tools (snake_case input; every field required — empty string / 0 = unset)

### `list_ops`
Input: `{ops: [{op, product_id, replaces_product_id, packs}] (1–20)}`.
- `op` is one of `add | remove | replace | set_quantity | mark_have | clear | undo`. `packs` is 1–99, and 0 means 1.
- Each op returns one `ListReceipt`: `{opId: "<turnId>:<index>", turnId, op, applied, reason?, before, after, lines}`. `before` / `after` are `BasketDigest {lineCount, packCount, sha}`.
- An unknown product, or a remove of a line that does not exist, gives `applied: false` with a `reason`.
- **Replay:** the same `turnId` replays the stored receipts unchanged and does not apply anything twice. The `opLog` is bounded to 64.
- **Undo:** restores `pendingUndo`, the basket before the last applied mutating turn. A second undo gives `nothing_to_undo`.

### `calculate`
Input: `{kind, items: [{product_id, packs}], budget_cents, persons, needed_amount, needed_unit}`.
- `kind` is one of `total | remaining_budget | cost_per_person | delta_if_replace | pairwise_difference | packs_needed | cost_of_used_portion | unit_price`.
- `items` empty means the to-buy list.
- All math uses integer cents, rounded half-up.
- **SPAR plus:**
  - `spPlus: false`: totals use regular prices, never card prices;
  - `spPlus: null`: both `with_card` and `without_card` are returned;
  - upcoming offers are never part of today's totals.
- Facts are `total` facts with labels such as `total_with_card`, `remaining_budget`, `cost_per_person`, `delta_if_replace`, `pairwise_difference` and `cost_of_used_portion`.

### `update_session`
Input: `{evidence, goal, goal_summary, budget_cents, clear_budget, servings, diet_add, exclude_terms}`.
- `evidence` must be a quote from the **current** user message (after folding case and diacritics). Otherwise the tool returns `not_permitted`.
- History or assistant text never sets a constraint.

## State v3 (`core/stateV3.ts`, contracts §5)
`SessionState` gains these fields; `v` stays the CAS counter:
- `schema: 3`
- `opLog` (≤ 64)
- `pendingUndo`
- `lastReceipts` (≤ 20)

Basket lines are ≤ 100. State keeps the existing Upstash key space and the 24 h TTL. No new keys are added.

**Switching pipelines mid-conversation (M11, `tests/unit/v2-core-state-roundtrip.test.ts`):** legacy → core → legacy → core on one store never resets and keeps the list and the CAS counter. The legacy engine writes its own shape (`normalizeState`), so a legacy turn drops `schema`, `opLog`, `pendingUndo` and `lastReceipts`. The next core turn migrates again: undo of a change made before the legacy turn gives `nothing_to_undo`, and replay of those earlier turn ids is no longer available.

## Contract additions (S7 §5, additive)
- `LedgerFact` gains optional `id` and new `total` labels.
- `quantity.label` is optional.
- `ToolName` gains `list_ops` and `calculate`.
- New types: `ListOpKind`, `ListReceipt`, `BasketDigest`, `OpLogEntry`.
- The new `SessionState` fields listed above.
- `EngineEvent` gains `receipt`.
- `done` gains `pipeline` and `factIds`.

`browserEvents.ts` drops `receipt` until Lead 4 decides the browser projection.

## Limits and what is not proven
- The offline fake-model scenarios prove the tools, state, validator, renderer, CAS and idempotency. They do **not** prove the model's language understanding, which needs the live comparison (`scripts/chat/compare-live.ts`, paid, not run).
- The validator checks numbers and list claims. It does not check non-numeric statements, such as a wrong product name with a correct price.
- Known validator gaps: a correct price inside a dropped claim sentence is lost with that sentence; a list claim phrased without the claim lexicon or a list word can pass; number words are recognised only next to a currency or percent unit.
- A product added only through `list_ops` has no offer in the turn ledger, so it shows no card unless a catalog tool or `calculate` priced it.

## Core tests (offline)
- `tests/unit/v2-core-*.test.ts`:
  - state / list ops / calculate property tests
  - scenarios (15, including the 8-turn breakfast and the C5 interleave)
  - validator corpus (C2 / C3)
  - claims / money / dates / absence (H2, H3, M5, L3)
  - legacy ↔ core state round trip (M11)
  - legacy snapshot (C1)
  - compare-live gate
- `npx tsx scripts/chat/count-regex.ts --max-core 99` (C8).
