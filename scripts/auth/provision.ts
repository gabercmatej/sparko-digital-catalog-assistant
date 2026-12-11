/**
 * Provisioning CLI for individual reviewer access (accounts live in Upstash Redis).
 *
 *   npm run auth:provision -- create --reviewer LidijaR --reviewer AlešP --admin sedem-admin --base-url https://sparko.vercel.app
 *   npm run auth:provision -- status
 *   npm run auth:provision -- reset --user LidijaR --base-url https://...
 *   npm run auth:provision -- rotate-password --user LidijaR
 *   npm run auth:provision -- revoke --user LidijaR
 *   npm run auth:provision -- delete-disposable --user s5disp-test1
 *
 * Passwords and activation tokens are written ONLY to a file under .secrets/ (git-ignored, mode 0600).
 * Stdout never contains them. See docs/ACCESS.md. The logic lives in ./lib.ts (importable, testable).
 */
import {
  UsageError,
  cmdCreate,
  cmdReset,
  cmdRotate,
  cmdStatus,
  deleteDisposable,
  loadEnvFile,
  one,
  openStore,
  parseArgs,
  requireUser,
  revokeAccount,
} from "./lib";

const HELP = `SPARko access provisioning

Usage: npm run auth:provision -- <command> [options]

Commands
  create   --reviewer <name> [--reviewer <name> ...] [--admin <name>] --base-url <https://...> [--rotate | --shared]
           Creates accounts with unique random passwords; reviewers get a one-time activation link.
           Existing usernames are skipped (with --rotate: new password, and for reviewers a new link).
           --shared: non-admin account usable from many browsers at once (password only, no link).
  status   Non-secret overview: role, status, activation, browsers, visits, last visit.
  reset    --user <name> --base-url <https://...>   Unbind the browser, sign out, new activation link.
  rotate-password --user <name>                      New password (signs the account out).
  revoke   --user <name>
           Sets the account to "revoked": every session ends immediately and login is refused.
  delete-disposable --user <name>
           Permanently deletes a disposable test account. Only usernames starting with "s5disp-",
           and only after "revoke". Deletes exact keys only (acct, user, accounts member, activation
           token, device slot, stats, visits, active marker); never SCAN/KEYS/FLUSH.
           Sessions are not indexed by account and are NOT deleted: they are invalidated as soon as
           the account is gone and expire on their own within 24 h.

Common options
  --env-file <path>   Load KEY=VALUE lines (does not override variables already set)
  --prefix <prefix>   Store key prefix (overrides SPARKO_STORE_PREFIX)
  --out <path>        Credentials file (must be under .secrets/ or outside the repository)
  --help

Required env: UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN).
Credentials go to .secrets/sparko-credentials-<timestamp>.txt; stdout never shows passwords or links.
For a single reviewer with a ready-to-send email, see: npm run auth:onboard -- --help`;

const COMMANDS = ["create", "status", "reset", "rotate-password", "revoke", "delete-disposable"];

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has("help") || !args.command || args.command === "help") return console.log(HELP);
  const envFile = one(args, "env-file");
  if (envFile) loadEnvFile(envFile);
  if (!COMMANDS.includes(args.command)) throw new UsageError(`Unknown command: ${args.command}`);
  const store = openStore(args);
  if (args.command === "create") await cmdCreate(args, store);
  else if (args.command === "status") await cmdStatus(store);
  else if (args.command === "reset") await cmdReset(args, store);
  else if (args.command === "rotate-password") await cmdRotate(args, store);
  else if (args.command === "revoke") {
    const name = (await requireUser(args, store)).username;
    console.log((await revokeAccount(store, name)).line);
  } else console.log((await deleteDisposable(store, one(args, "user") ?? "")).line);
}

main().catch((err) => {
  if (err instanceof UsageError) console.error(`${err.message}\n(run with --help for usage)`);
  else console.error(`Failed: ${err instanceof Error ? err.message : "unknown error"}`);
  process.exit(1);
});
