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
