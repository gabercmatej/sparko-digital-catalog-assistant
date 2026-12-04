# REVIEWER ONBOARDING — SPARko

One command per reviewer. No secret ever appears in the terminal, the repository or this document.

## Prerequisites

- An env file with the production Upstash credentials (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`), kept **outside** the repository or under `.secrets/`. Never commit or paste it.
- Run from the repository root, `npm ci` done.

## 1. Create the account

```bash
npm run auth:onboard -- --reviewer "Ime P." --env-file <path-to-env-file> [--contact "Ime Priimek, ime@domena.si"]
```

- Username = display name without spaces and dots (`"Ime P."` → `ImeP`); override with `--username`.
- Base URL defaults to production (`https://sparko-digital-catalog-assistant.vercel.app`); override with `--base-url`.
- Refuses if the username already exists (never rotates). For an existing account use `auth:provision -- reset` (below).
- Stdout shows only `created <username>` and `files <dir>`.
- Files go to a new directory `~/.sparko-secrets/<username>-<YYYYMMDD-HHMMSS>/` (or `--out-dir`), owner-only:
  - `credentials.txt` — username, password, activation link.
  - `email.txt` — ready-to-send Slovenian message.

## 2. Send

- Send the reviewer **only** their own `email.txt`. Ideally send the activation link and the password through two different channels.
- Tell them: open the link **in the browser they will keep using** (phone or computer). The link works once and binds the account to that one browser.
- Then delete the directory (`credentials.txt`, `email.txt`). The password cannot be recovered later — only rotated.

## 3. Check

```bash
npm run auth:provision -- status --env-file <path-to-env-file>
```

Non-secret table. After the reviewer activates: `status active`, `activated yes <time>`, `browser bound`.

## Common requests

| Situation | Command | Then |
|---|---|---|
| New phone / browser, cleared cookies, lost link | `npm run auth:provision -- reset --user <name> --base-url https://sparko-digital-catalog-assistant.vercel.app --env-file <...>` | Unbinds the browser, ends sessions, writes a new activation link to a credentials file (password unchanged). Send the new link; the old one stops working. |
| Forgotten / leaked password | `npm run auth:provision -- rotate-password --user <name> --env-file <...>` | New password in a credentials file; signs the account out; browser binding stays. |
| Access ends | `npm run auth:provision -- revoke --user <name> --env-file <...>` | Every session ends immediately; login shows "revoked". |

Credentials files from `reset` / `rotate-password` go to `.secrets/sparko-credentials-<timestamp>.txt` (git-ignored) unless `--out` is given. Delete them after sending.

## What the reviewer sees (for support)

| Message code (`/prijava?napaka=`) | Meaning | Fix |
|---|---|---|
| `invalid` | Wrong username or password | Check spelling (username is case- and accent-insensitive) |
| `not_activated` | Account never activated | Use the activation link first |
| `device_limit` | Account is bound to another browser | `reset`, send the new link |
| `activation_invalid` | Link already used or replaced | `reset`, send the new link |
| `revoked` | Access ended | Intentional, or create a new account |
| `rate_limited` | Too many attempts | Wait 15 minutes |

## Rules

- One person = one account = one browser. Never share accounts or links.
- Never put passwords or links in tickets, chat logs, commits or screenshots.
- Never run `delete-disposable` on a real reviewer (it refuses anything not starting with `s5disp-` anyway).
