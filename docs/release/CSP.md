# Content-Security-Policy: state and decision (S8)

Owner: Lead 5. Source: `next.config.ts` (`CSP`, `CSP_ENFORCED`, `CSP_ENFORCE_FULL`). Next.js guide read:
`node_modules/next/dist/docs/app/guides/content-security-policy.md` ("Without Nonces"; nonces force dynamic rendering).

## What production sends today (unchanged in S8)

| Header | Value | Mode |
| --- | --- | --- |
| `Content-Security-Policy` | `frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'` | enforced (since S7) |
| `Content-Security-Policy-Report-Only` | `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` | report only |

Plus `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, HSTS (no preload),
`Permissions-Policy`.

## S8 change: a build-time switch, default OFF

`SPARKO_CSP_ENFORCE=1` (also `on`/`true`/`yes`) at **build** time sends the full policy as the enforced
`Content-Security-Policy` and drops the Report-Only header. `headers()` in `next.config` is evaluated at build, so a
runtime env change does nothing until the next build. Unset = today's production behaviour, byte for byte.

`tests/e2e/release-headers.spec.ts` follows the switch: it asserts the full policy under the right header name, that the
safe subset is always enforced, and (in enforce mode) that no Report-Only header is sent; its violation test loads
`/domov`, `/letak`, `/moj-katalog` and fails on any `securitypolicyviolation` event.

## Recommendation: keep Report-Only in production for now

Enforcing is not yet *provably* safe for reviewers, because:

1. **No report endpoint.** Report-Only violations in production go nowhere (no `report-to` / `report-uri`), so there
   is no evidence from real reviewer browsers (Safari iOS, Samsung Internet, in-app browsers, translation, extensions).
   The E2E evidence covers Chromium only, on the pages the suite visits.
2. **`script-src 'unsafe-inline'`** is required without nonces (Next.js injects inline bootstrap scripts), so enforcing
   adds little XSS protection beyond what the enforced subset already gives. The real gain needs nonces (forces every page
   to render dynamically, no CDN caching, incompatible with PPR) or the experimental `experimental.sri` hash mode, which
   is not tested here.
3. **Third-party injection.** Browser translation (Chrome/Edge "Translate this page"), password managers and accessibility
   extensions can inject styles/scripts/images from other origins; under enforcement they would be blocked silently
   (this rarely breaks the app, but it is untested).

The cost of keeping Report-Only is small: clickjacking, `<base>` hijack, form exfiltration and plugins are already
blocked by the enforced subset.

## To enforce later (coordinator decision)

1. Add a same-origin report collector (e.g. `POST /api/csp-report`, unauthenticated, rate-limited, logs a redacted
   summary) and `report-to`/`report-uri` to the Report-Only header; ship it and collect a week of real reviewer traffic.
2. Zero unexpected violations -> build with `SPARKO_CSP_ENFORCE=1`, run the release E2E suite in that build, deploy as a
   preview, run `docs/release/PROD-SMOKE.md` against the preview.
3. Rollback = rebuild without the variable (or promote the previous deployment, `docs/release/ROLLBACK.md`).

## Evidence from S8

See `handover/s8/STATUS-lead5.md` (release suite run in the default build; any enforce-mode run is listed there with
its exact counts).
