# STATUS Lead 3: Personalization & Recommendation Intelligence (branch sprint7/final-lead3, from s7-rc1 fdc4aaf)
Models used: Opus only (no Sonnet workers). Paid model calls: 0. Production Upstash/.env.upstash.local: never used.

## Architecture
- `src/lib/personalization/`: schema (v1, zod), learn (deterministic, idempotent by eventId: 128-id ring, 500 events/day cap,
  bounded pref caps), rank, policy (sensitive-product skip list), chatContext, store (CAS on one JSON key
  `sparko:v2:pers:{accountId}:profile`, ≤48 KB, 180-day inactivity TTL), storeAdapter (C3 stub → null), flag, http.
- C4 exports in `index.ts`: recordShoppingEvent, getRecommendations, getChatPersonalizationContext, deleteAllPersonalization.
- API `/api/personalization` (GET view, PUT on/off, DELETE all), `/events` (POST ≤20), `/recommendations`, `/preferences/[key]`
  (PATCH correct, DELETE remove). Same-origin + session checks; all 404 when the flag is off, except DELETE all.
- UI `src/components/personalization/`: ForYouSection "Priporočila zate" (Home/discounts/new catalogs), Moj katalog merge,
  PersonalizationSettings, PersonalizationTracker (save/unsave diffs after hydration). Client sends only for opted-in users.
- Flag `NEXT_PUBLIC_SPARKO_PERSONALIZATION` default OFF; per-account opt-in default OFF; cold start = editorial/discount list.

## Signals and weights
save 3, like 4, rec_accepted 2, chat_request 1.5, compare 1, search 1 (no query text), category_browse 1, view 0.5, unsave -1.5;
dislike/rec_rejected create a dislike/rejection. 21-day half-life; same-day damping. Temporary (1 day) expires in 7 d;
long-term (2+ days) in 120 d; rejections 30 d; dislikes 180 d. Dietary + price sensitivity explicit only; sensitive products never learned from.
## Ranking
Explicit request +10 (+5 named product) beats every personal weight (explicit category 4, long-term 3, recent 1.5, brand 2, ...);
≤2 per category and per brand plus non-personal slots; cheaper relevant items kept; only offers current today; no stock claims.
Every item carries a verified Slovenian reason. New-catalog surface = catalogs ≤7 days old, deduplicated per article.
## Controls
On/off (off clears inferred, keeps explicit), view with source/term/expiry, correct category/brand, remove one, delete all.
docs/privacy/personalization.md for SPAR legal review: no compliance claim, 7 open questions.

## Tests (verified on this machine)
- Lead 3 suites: 6 files, 63 tests passed (synthetic users, in-memory store fakes).
- Offline synthetic metrics (logs/lead3-offline-metrics.log): mean P@6 cold 0.048 → personalized 0.333, 4.14 distinct
  categories per 6. Scripted users over catalog data: NOT real-user satisfaction, CTR or conversion.
- C6: typecheck OK, lint 0 errors (32 warnings, none in Lead 3 files), validate:data OK, build OK.
  `npm test` full: 7 failed / 2520 passed. eval-leak fixed via baseline; the other 6 are timing/EPERM; 3 unit files pass isolated,
  ingest-r3-verify isolated still has 1 beforeAll timeout (no ingest file touched). See logs/lead3-test-reruns.log.
## Shared-file edits (additive)
AppShell.tsx (tracker mount; not in listed shared files), HomeView.tsx, CollectionView.tsx, SettingsPanel.tsx,
evals/v2/leak-baseline.json (+4 keys for "brez laktoze"). Imports CAS_SCRIPT from assistant/v2/sessionStoreUpstash (read-only).
## Open issues
- Chat wiring + account-deletion hook + C3 swap are requests (REQUESTS.md L3→L5-1..4, L3→L4-1); not implemented here.
- With the flag on, Home gets a 4th block in the 3-zone layout (scrolls); restyle once Figma lands. No E2E/browser run done.
- Flag not added to .env.example/Vercel. Untested against real Upstash (fakes only).
