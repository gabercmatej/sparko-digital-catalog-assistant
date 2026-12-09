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

## 7. User controls (Nastavitve → "Priporočila zate")

On/off; view all stored preferences with source ("tvoja izbira" / "iz tvojih dejanj"), term and expiry; correct a
category or brand (zanima / ne zanima); remove a single preference; "Izbriši podatke za priporočila" deletes the
whole record (works even when the build flag is off). Every suggestion shows the reason it was shown.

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
