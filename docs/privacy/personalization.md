# SPARko personalization ("Priporočila zate"): data description for legal review

Status: draft prepared by engineering (S7, Lead 3) **for review by SPAR legal**. This document describes what the
software does. It is not a legal assessment and makes no claim of compliance with the GDPR or any other law.
Everything marked *Open question* needs a decision by SPAR before the feature is switched on for users.

## 1. What the feature does

Personal shopping suggestions inside the app (Home, Moj katalog, discounts view, new-catalogs view) and, if Lead 5
wires it, optional hints for the chat assistant. The suggestions are computed deterministically on the server from
catalog data and a small per-account profile. No language model is called to learn or to rank.

## 2. Switches and defaults

| Level | Default | Effect when off |
|---|---|---|
| Build flag `NEXT_PUBLIC_SPARKO_PERSONALIZATION` | off | No UI, no tracking code sends anything, personalization API returns 404 (except delete-all). |
| Per-account setting (Nastavitve, "Priporočila zate") | off | Nothing is learned or stored; suggestions are the same for everyone. |

Turning the per-account setting on is an explicit user action; `consentAt` records when. The app is fully usable
with personalization off.

## 3. Data inventory (one record per account)

Stored in the app's existing Upstash Redis database under `sparko:v2:pers:{accountId}:profile` (JSON, max 48 KB).

| Field | Content |
|---|---|
| `enabled`, `consentAt`, `createdAt`, `updatedAt` | Switch state and timestamps. |
| `prefs` | Shopping preferences, each: kind, value, source (explicit / inferred), like / dislike, contributing signal types, score, support count, up to 5 distinct days, expiry date. |
| `seen` | Ids of the last 128 processed events (only to ignore duplicates). Ids are app-generated (e.g. `save:<productId>:<time>`). |
| `stats`, `daily` | Counters (events applied / duplicate / ignored / skipped as sensitive / capped) and a daily event count. |

Preference kinds: product category, brand, product line, pack size, specific articles (liked, rejected, useful),
interest in discounts, and two settings that are **only ever entered by the user**: dietary needs
(brez glutena, brez laktoze, vegetarijansko, vegansko) and price sensitivity.

**Not stored:** chat messages or chat text, search text, free text of any kind, location or GPS, purchase history
(the app has none; a saved product is never described as bought), device data, contact data. The preferred store is
owned by the store-selection feature and only read, never copied.

## 4. Signals (what can teach the profile) and weights

In-app actions only: save (3), like (4), recommendation accepted (2), chat request resolved to catalog products or
categories (1.5), compare (1), search resolved to catalog items (1, query text is never sent), category browse (1),
view (0.5), unsave (-1.5); dislike and "not interested" create a dislike / rejection. Same-day repeats of light
signals count less. Evidence decays with a 21-day half-life. Max 500 events per account per day.

## 5. Things the software deliberately never infers

- Health, diet, pregnancy, religion, ethnicity, sexual orientation, financial hardship, household composition.
- Products whose names or categories could reveal such facts (e.g. gluten-free, lactose-free, vegan, halal,
  kosher, baby food, nappies, pregnancy tests, incontinence, contraception, pharmacy, supplements; categories
  `otroci`, `otroska-hrana`) are **skipped entirely** by the learner: no category, brand, line or pack size is
  learned from them. Dietary needs and price sensitivity exist only as explicit settings.

## 6. Retention

| Item | Lifetime |
|---|---|
| Whole profile | Deleted automatically after 180 days without any write (inactivity TTL). |
| Inferred short-term preference (one day of support) | Expires after 7 days. |
| Inferred long-term preference (2+ days, 2+ interactions) | Expires 120 days after last support. |
| Rejected article ("ne zanima me") | 30 days. |
| Inferred dislike | 180 days. |
| Explicit settings and explicit likes / dislikes | Until the user changes or removes them, or the profile expires. |
| Switching personalization off | Immediately deletes all inferred preferences; explicit settings are kept (stated in the UI). |

## 6a. Retention and deletion (S8)

These rules are enforced in code (`src/lib/personalization/store.ts`, `index.ts`, `keys.ts`) and supersede the
whole-profile and opt-out rows of section 6.

- **Sliding inactivity TTL:** `RETENTION_DAYS = 180`, re-armed on every write of an enabled profile.
- **Absolute ceiling:** `MAX_PROFILE_AGE_DAYS = 365` from `consentAt`. Every write sets the TTL to
  `min(180 days, consentAt + 365 days - now)` (at least 1 second). A profile older than `consentAt + 365 days`
  is deleted when it is next loaded or written and is treated as absent: nothing is learned again until the user
  consents anew (a fresh `consentAt`).
- **Opting out:** the profile keeps ONLY non-sensitive explicit settings (explicit category, brand, variant,
  pack size and product preferences). Inferred preferences, dietary needs, price sensitivity, discount interest,
  rejected / useful articles, the processed-event ring and all counters are removed. The remaining record gets a
  short TTL, `DISABLED_RETENTION_DAYS = 30`. Turning it on again requires a new opt-in (new `consentAt`).
- **Before consent:** with no profile or with personalization off, events, stated preferences and recommendation
  or chat requests create no key and learn nothing; existing accounts are never given a profile automatically.
- **Delete all** ("Izbriši podatke za priporočila", also `delete-disposable` for disposable test accounts) erases
  these per-account keys with one `DEL`: `sparko:v2:pers:{accountId}:profile` and `sparko:v2:pref:{accountId}:store`
  (the preferred store). No other per-account personalization keys exist (no per-account metrics are stored).
- Account ids are validated (`[A-Za-z0-9_-]`, 1 to 64 characters); anything else is rejected and nothing is written.

## 6b. Erase path while the build flag is OFF (S9 A3-03)

Production ships with `NEXT_PUBLIC_SPARKO_PERSONALIZATION` off. Data written while a build had it on stays
deletable; nothing below needs the flag to be switched on. Verified by `tests/unit/s9-personalization-off-routes.test.ts`
(every route discovered on disk, ten OFF spellings) and `tests/unit/lead4-flag-off.test.ts`.

**API: `DELETE /api/personalization`** (`src/app/api/personalization/route.ts`, the only handler with
`allowWhenOff`). Checks in order:

| Step | Result |
|---|---|
| Feature switch | Skipped for this one handler; every other personalization handler answers `404 {code:"disabled"}` first. |
| Same origin (`requireSameOrigin`) | Cross-site request: `403 {code:"forbidden"}`. |
| Session | Session store down: `503`; signed out: `401 {code:"unauthorized"}`. |
| Erase (`deleteAllPersonalization`, `ignoreSwitch`) | `200 {ok:true}`; store error: `503 {code:"unavailable"}` (logged without content). |

It erases, for the signed-in account only, `sparko:v2:pers:{accountId}:profile` and `sparko:v2:pref:{accountId}:store`
(preferred store), finishing with one `DEL` of both keys (`erasePersonalization`, `src/lib/personalization/keys.ts`).
Only `DEL` commands run; nothing is read back or recreated. Responses carry `Cache-Control: no-store`. The account
id comes from the session, never from the request.

**Not available while OFF:** `GET`/`PUT /api/personalization`, `POST .../events`, `POST .../recommendations`,
`PATCH` and `DELETE /api/personalization/preferences/{key}` (removing a single preference). All answer 404 before
the origin check, the session or the store, so a client cannot learn whether data exists. The preferred-store
API (`/api/stores/preferred`) is gated by a different flag (`NEXT_PUBLIC_SPARKO_STORE_FINDER`, off) and also 404s;
its key is still erased by the delete-all above.

**User interface while OFF:** the settings panel (`PersonalizationSettings`) renders nothing, so there is no button;
the erase is reachable through the API only (a signed-in same-origin `DELETE`). *Open question / gap:* if data was
collected while the flag was on, decide whether users need a visible erase control while it is off. Until then
the operator paths below apply.

**Operator paths (no UI):**
- Disposable test accounts (`s5disp-*`): `npm run auth:provision -- revoke --user <name>`, then
  `delete-disposable --user <name>`; the delete includes both personalization keys (`scripts/auth/lib.ts`).
- Real reviewer accounts: `revoke` ends sessions but does not delete personalization keys; they expire through the
  TTLs below. Erasing them early needs an exact-key `DEL` of the two keys above (never a pattern or SCAN delete).

**TTLs that apply without any action** (section 6a): profile sliding inactivity TTL 180 days
(`RETENTION_DAYS`), absolute ceiling 365 days from `consentAt` (`MAX_PROFILE_AGE_DAYS`), 30 days after opting out
(`DISABLED_RETENTION_DAYS`); the preferred-store key 180 days, refreshed on each write (`PREFERRED_STORE_TTL_SECONDS`).
While the flag is OFF nothing writes, so no TTL is re-armed and every existing key expires on schedule: at most
180 days after its last write (30 days for an opted-out profile).

## 7. User controls (Nastavitve → "Priporočila zate")

On/off; view all stored preferences with source ("tvoja izbira" / "iz tvojih dejanj"), term and expiry; correct a
category or brand (zanima / ne zanima); remove a single preference; "Izbriši podatke za priporočila" deletes the
whole record. The erase API also works when the build flag is off, but the panel is then hidden (section 6b). Every suggestion shows the reason it was shown.

## 8. Recommendation behaviour relevant to users

Explicit requests override learned preferences; cheaper relevant products are never hidden; at most 2 items per
category and per brand, plus non-personalized slots, to avoid a filter bubble; only offers valid today are shown
as current; no stock or availability claims.

## 9. Open questions for SPAR legal

1. Legal basis and the exact wording of the opt-in text and of the privacy notice for this feature.
2. Whether the explicit dietary setting is treated as special-category (health) data, and if so whether it should be
   removed or require separate explicit consent.
3. Whether the 180-day inactivity retention and the per-item lifetimes above are acceptable.
4. Whether the "skip sensitive products" list (section 5) is sufficient; it is a fixed keyword list.
5. Account deletion: the app currently only revokes accounts. Any future account-deletion flow must also call
   `deleteAllPersonalization`; should revocation delete the profile as well?
6. Data-subject access requests: the in-app view shows all stored preferences; is an export format required?
7. Processor terms for Upstash (hosting region) cover this additional data.
