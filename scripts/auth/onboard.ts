/**
 * Onboards exactly ONE reviewer: creates the account, writes credentials.txt + email.txt (Slovenian)
 * into a new directory outside the repository. Never rotates an existing account.
 *
 *   npm run auth:onboard -- --reviewer "Ime P." [--base-url https://...] [--username <name>]
 *       [--env-file <path>] [--prefix <p>] [--out-dir <dir>] [--contact "<name, email>"] [--layout dir|flat]
 *
 * Stdout shows only the username and the directory; never the password or the link.
 */
import { DEFAULT_BASE_URL, UsageError, loadEnvFile, one, onboardReviewer, openStore, parseArgs } from "./lib";

const HELP = `SPARko reviewer onboarding

Usage: npm run auth:onboard -- --reviewer "Ime P." [options]

Options
  --reviewer <name>   Display name (required). Username = name without spaces and dots ("Ime P." -> "ImeP").
  --username <name>   Use this username instead of the derived one.
  --base-url <url>    App address (default ${DEFAULT_BASE_URL})
  --out-dir <dir>     Parent directory (default ~/.sparko-secrets; must be outside the repo or under .secrets/).
                      A new directory <username>-<YYYYMMDD-HHMMSS> is created (mode 0700, files 0600, never overwritten).
  --layout dir|flat   dir (default): new <username>-<ts>/ directory with credentials.txt + email.txt.
                      flat: sparko-<username>-credentials-<YYYYMMDD>.txt + sparko-<username>-email-<YYYYMMDD>.txt
                      directly in --out-dir, Sedem email template (UTF-8 BOM), as used for NinaŠ. Never overwrites.
  --contact "<text>"  Administrator contact shown in the email (default "[ime in e-pošta skrbnika]")
  --env-file <path>   Load KEY=VALUE lines (does not override variables already set)
  --prefix <prefix>   Store key prefix (overrides SPARKO_STORE_PREFIX)
  --help

Creates credentials.txt and email.txt. Refuses if the account already exists (no rotate).
Stdout never shows the password or the activation link.`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has("help") || process.argv.length <= 2) return console.log(HELP);
  const reviewer = one(args, "reviewer");
  if (!reviewer) throw new UsageError("--reviewer <name> is required.");
  const envFile = one(args, "env-file");
  if (envFile) loadEnvFile(envFile);
  const store = openStore(args);
  const res = await onboardReviewer(store, {
    reviewer,
    username: one(args, "username"),
    baseUrl: one(args, "base-url"),
    outDir: one(args, "out-dir"),
    contact: one(args, "contact"),
    layout: one(args, "layout") as "dir" | "flat" | undefined,
  });
  console.log(`created  ${res.username}`);
  for (const f of res.files) console.log(`file     ${f}`);
}

main().catch((err) => {
  if (err instanceof UsageError) console.error(`${err.message}\n(run with --help for usage)`);
  else console.error(`Failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
