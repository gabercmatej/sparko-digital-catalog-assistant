/**
 * Shared, importable logic for the auth CLIs (provision.ts, onboard.ts). Nothing here runs on import.
 * Functions take a store plus options and return structured results; CLI entry points do the printing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  MAX_DEVICES,
  createAccount,
  findAccountByUsername,
  foldUsername,
  generatePassword,
  getAccount,
  issueActivationToken,
  listAccounts,
  listDevices,
  resetAccess,
  setPasswordHash,
  setStatus,
  type Account,
  type Role,
} from "../../src/lib/auth/accounts";
import { getStats } from "../../src/lib/auth/analytics";
import { hashPassword } from "../../src/lib/auth/password";
import { personalizationKeys } from "../../src/lib/personalization/keys";
import { DEFAULT_PREFIX, createStore, storeCredentials, type Command, type Store } from "../../src/lib/auth/store";

export class UsageError extends Error {}

export type HashParams = { N: number; r: number; p: number };
export type Log = (line: string) => void;

export const DISPOSABLE_PREFIX = "s5disp-";
export const DEFAULT_BASE_URL = "https://sparko-digital-catalog-assistant.vercel.app";

// ------------------------------------------------------------------------------------ args / env

export type Args = { command: string; opts: Map<string, string[]>; flags: Set<string> };

const FLAG_OPTIONS = new Set(["rotate", "shared", "help"]);

export function parseArgs(argv: string[]): Args {
  const opts = new Map<string, string[]>();
  const flags = new Set<string>();
  let command = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const name = a.slice(2);
      if (FLAG_OPTIONS.has(name)) {
        flags.add(name);
        continue;
      }
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`Option --${name} needs a value.`);
      opts.set(name, [...(opts.get(name) ?? []), value]);
    } else if (!command) {
      command = a;
    } else {
      throw new UsageError(`Unexpected argument: ${a}`);
    }
  }
  return { command, opts, flags };
}

export const one = (args: Args, name: string) => args.opts.get(name)?.at(-1);

/** Loads simple KEY=VALUE lines (optionally quoted, `export ` and comments allowed); never overrides set variables. */
export function loadEnvFile(path: string) {
  if (!existsSync(path)) throw new UsageError(`Env file not found: ${path}`);
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const q = value[0];
    if ((q === '"' || q === "'") && value.lastIndexOf(q) > 0) value = value.slice(1, value.lastIndexOf(q));
    else value = value.replace(/\s+#.*$/, "");
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

export function validateUsername(name: string): string {
  const v = name.trim();
  if (v.length < 1 || v.length > 64 || /\s/.test(v)) throw new UsageError(`Invalid username "${name}": 1-64 characters, no whitespace.`);
  return v;
}

export function validateBaseUrl(raw: string | undefined): string {
  if (!raw) throw new UsageError("--base-url <https://...> is required.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError(`Invalid --base-url "${raw}".`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new UsageError("--base-url must be http(s).");
  return url.origin;
}

export function openStore(args: Args): Store {
  const prefix = one(args, "prefix") ?? (process.env.SPARKO_STORE_PREFIX?.trim() || DEFAULT_PREFIX);
  const creds = storeCredentials(process.env);
  if (!creds) {
    throw new UsageError(
      "Store not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN), e.g. via --env-file .env.local.",
    );
  }
  return createStore({ ...creds, prefix, timeoutMs: 15000 });
}

// ---------------------------------------------------------------------------------- file output

const pad = (n: number) => String(n).padStart(2, "0");
export const timestamp = (d = new Date()) =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** Throws unless `path` is outside `repoRoot`, or inside `<repoRoot>/.secrets`. */
export function assertOutsideRepo(path: string, repoRoot: string, what = "--out") {
  const rel = relative(repoRoot, path);
  const insideRepo = !rel.startsWith("..") && !isAbsolute(rel);
  if (insideRepo && rel.split(/[\\/]/)[0] !== ".secrets") {
    throw new UsageError(`${what} inside the repository must be under .secrets/ (git-ignored).`);
  }
}

export function outputPath(args: Args, repoRoot = process.cwd()): string {
  const custom = one(args, "out");
  const path = resolve(custom ?? `.secrets/sparko-credentials-${timestamp()}.txt`);
  assertOutsideRepo(path, repoRoot);
  if (existsSync(path)) throw new UsageError(`Refusing to overwrite existing file: ${path}`);
  return path;
}

export function writeSecretsFile(path: string, content: string) {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
}

export const fmtTime = (ms: number | null | undefined) =>
  ms
    ? new Intl.DateTimeFormat("sl-SI", { timeZone: "Europe/Ljubljana", dateStyle: "short", timeStyle: "short" }).format(new Date(ms))
    : "-";

// ------------------------------------------------------------------------- provision rendering

export type Entry = { account: Account; password: string | null; token?: string };

function messageFor(e: Entry, baseUrl: string): string {
  return [
    "Pozdravljeni!",
    "",
    "Za vpogled v SPARko vas vabimo, da se prijavite prek spodnje osebne povezave. Povezava deluje samo enkrat. Dostop bo vezan izključno na brskalnik, v katerem jo prvič odprete, zato jo odprite v brskalniku in na napravi, ki ju boste uporabljali (ne v zasebnem/incognito oknu).",
    "",
    `Povezava: ${baseUrl}/aktivacija?token=${e.token}`,
    `Uporabniško ime: ${e.account.username}`,
    `Geslo: ${e.password ?? "(nespremenjeno, uporabite svoje obstoječe geslo)"}`,
    "",
    "Pozneje se v aplikacijo vračate na običajnem naslovu v istem brskalniku; ob poteku seje se ponovno prijavite z uporabniškim imenom in geslom. Prijava iz drugega brskalnika ali naprave ni mogoča (tudi drug brskalnik na istem telefonu). Če zamenjate brskalnik ali izbrišete piškotke, se obrnite na skrbnika za ponastavitev dostopa.",
    "",
    "Lep pozdrav",
  ].join("\n");
}

export function renderFile(title: string, entries: Entry[], baseUrl: string | null): string {
  const out = [
    `SPARko credentials - ${title}`,
    `Generated: ${new Date().toISOString()}`,
    "CONFIDENTIAL. Send each person only their own block, then delete this file.",
    "",
  ];
  for (const e of entries) {
    out.push("=".repeat(60), `Username: ${e.account.username}`, `Role: ${e.account.role}`);
    out.push(e.password ? `Password: ${e.password}` : "Password: (unchanged)");
    if (e.token && baseUrl) out.push(`Activation URL: ${baseUrl}/aktivacija?token=${e.token}`);
    out.push("");
    if (e.account.role === "reviewer" && e.token && baseUrl) out.push("--- Message (Slovenian) ---", messageFor(e, baseUrl), "");
  }
  return out.join("\n");
}

function finish(path: string, title: string, entries: Entry[], baseUrl: string | null, log: Log) {
  if (!entries.length) {
    log("Nothing to write.");
    return;
  }
  writeSecretsFile(path, renderFile(title, entries, baseUrl));
  log(`\nCredentials written to ${path}`);
  log("Send each person only their own details, then delete the file. Nothing secret was printed here.");
}

// -------------------------------------------------------------------------------------- commands

export type CmdOptions = { log?: Log; hash?: HashParams; repoRoot?: string };

export async function cmdCreate(args: Args, store: Store, o: CmdOptions = {}) {
  const log = o.log ?? console.log;
  const reviewers = (args.opts.get("reviewer") ?? []).map(validateUsername);
  const admins = (args.opts.get("admin") ?? []).map(validateUsername);
  if (!reviewers.length && !admins.length) throw new UsageError("create needs at least one --reviewer or --admin.");
  const shared = args.flags.has("shared");
  if (shared && (admins.length || args.flags.has("rotate"))) throw new UsageError("--shared only creates new reviewer accounts.");
  const baseUrl = reviewers.length || one(args, "base-url") ? validateBaseUrl(one(args, "base-url")) : null;
  const rotate = args.flags.has("rotate");
  const path = outputPath(args, o.repoRoot);
  const wanted: { name: string; role: Role }[] = [
    ...reviewers.map((name) => ({ name, role: "reviewer" as const })),
    ...admins.map((name) => ({ name, role: "admin" as const })),
  ];
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const { name, role } of wanted) {
    const key = foldUsername(name);
    if (seen.has(key)) {
      log(`skip     ${name}: listed twice`);
      continue;
    }
    seen.add(key);
    const existing = await findAccountByUsername(store, name);
    if (existing && !rotate) {
      log(`skip     ${existing.username}: already exists (use --rotate, or the reset / rotate-password commands)`);
      continue;
    }
    const password = generatePassword();
    if (existing) {
      await setPasswordHash(store, existing.id, await hashPassword(password, o.hash));
      const token = existing.role === "reviewer" && !existing.shared ? await resetAccess(store, existing) : undefined;
      entries.push({ account: existing, password, token });
      log(`rotated  ${existing.username} (${existing.role})`);
      continue;
    }
    const account = await createAccount(store, { username: name, role, passwordHash: await hashPassword(password, o.hash), shared });
    if (!account) {
      log(`skip     ${name}: already exists`);
      continue;
    }
    const token = role === "reviewer" && !shared ? await issueActivationToken(store, account) : undefined;
    entries.push({ account, password, token });
    log(`created  ${account.username} (${role}${shared ? ", shared" : ""})`);
  }
  finish(path, "create", entries, baseUrl, log);
}

export async function requireUser(args: Args, store: Store): Promise<Account> {
  const name = one(args, "user");
  if (!name) throw new UsageError("--user <username> is required.");
  const account = await findAccountByUsername(store, validateUsername(name));
  if (!account) throw new UsageError(`No such user: ${name}`);
  return account;
}

export async function cmdReset(args: Args, store: Store, o: CmdOptions = {}) {
  const log = o.log ?? console.log;
  const baseUrl = validateBaseUrl(one(args, "base-url"));
  const path = outputPath(args, o.repoRoot);
  const account = await requireUser(args, store);
  if (account.role !== "reviewer") throw new UsageError("reset applies to reviewer accounts only.");
  const token = await resetAccess(store, account);
  log(`reset    ${account.username}: browser unbound, sessions ended, new activation link issued`);
  finish(path, "reset", [{ account, password: null, token }], baseUrl, log);
}

export async function cmdRotate(args: Args, store: Store, o: CmdOptions = {}) {
  const log = o.log ?? console.log;
  const path = outputPath(args, o.repoRoot);
  const account = await requireUser(args, store);
  const password = generatePassword();
  await setPasswordHash(store, account.id, await hashPassword(password, o.hash));
  log(`rotated  ${account.username}: password changed, sessions ended`);
  finish(path, "rotate-password", [{ account, password }], null, log);
}

export async function cmdStatus(store: Store, o: CmdOptions = {}) {
  const log = o.log ?? console.log;
  const accounts = await listAccounts(store);
  if (!accounts.length) return log("No accounts yet.");
  const stats = await getStats(store, accounts.map((a) => a.id));
  const rows = [["username", "role", "status", "activated", "browser", "visits", "last visit"]];
  for (const a of accounts) {
    const devices = await listDevices(store, a.id);
    const s = stats[a.id];
    rows.push([
      a.username,
      a.role,
      a.status,
      a.activatedAt ? `yes ${fmtTime(a.activatedAt)}` : "no",
      devices.length ? "bound" : "-",
      String(s?.visits ?? 0),
      fmtTime(s?.lastSeen),
    ]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => [...r[i]].length)));
  for (const r of rows) log(r.map((c, i) => c + " ".repeat(widths[i] - [...c].length)).join("  ").trimEnd());
}

// ------------------------------------------------------------------------ revoke / delete

export type RevokeResult = { account: Account; alreadyRevoked: boolean; line: string };

/** Sets status "revoked" (bumps gen, which ends every session). No-op note if already revoked. */
export async function revokeAccount(store: Store, name: string): Promise<RevokeResult> {
  const account = await findAccountByUsername(store, validateUsername(name));
  if (!account) throw new UsageError(`No such user: ${name}`);
  if (account.status === "revoked") {
    return { account, alreadyRevoked: true, line: `note     ${account.username}: already revoked` };
  }
  await setStatus(store, account.id, "revoked");
  return { account, alreadyRevoked: false, line: `revoked  ${account.username}: sessions ended` };
}

export type DeleteResult = { username: string; keys: number; line: string };

/**
 * Deletes ONE disposable test account by exact keys. Guards: username (raw and folded) and stored
 * username start with "s5disp-", account must be revoked first, user:<fold> must map to this id.
 * Sessions are not indexed by account, so they are not deleted (no SCAN): they are invalid as soon as
 * acct:<id> is gone and expire on their own after 24 h.
 */
export async function deleteDisposable(store: Store, name: string): Promise<DeleteResult> {
  const raw = validateUsername(name);
  const fold = foldUsername(raw);
  if (!raw.startsWith(DISPOSABLE_PREFIX) || !fold.startsWith(DISPOSABLE_PREFIX)) {
    throw new UsageError(`delete-disposable only works on usernames starting with "${DISPOSABLE_PREFIX}".`);
  }
  const found = await findAccountByUsername(store, raw);
  if (!found) throw new UsageError(`No such user: ${name}`);
  const account = await getAccount(store, found.id);
  if (!account || !account.username.startsWith(DISPOSABLE_PREFIX)) {
    throw new UsageError(`Stored username does not start with "${DISPOSABLE_PREFIX}"; refusing.`);
  }
  if (account.status !== "revoked") throw new UsageError(`Revoke ${account.username} first (revoke --user ...), then delete.`);
  const mapped = await store.run("GET", store.key("user", fold));
  if (mapped !== account.id) throw new UsageError(`${store.key("user", fold)} does not map to ${account.id}; refusing.`);

  const delKeys = [
    store.key("acct", account.id),
    store.key("user", fold),
    ...(account.actHash ? [store.key("act", account.actHash)] : []),
    ...Array.from({ length: MAX_DEVICES }, (_, i) => store.key("dev", account.id, i + 1)),
    store.key("stats", account.id),
    store.key("visits", account.id),
    store.key("active", account.id),
    ...personalizationKeys(store, account.id), // S7 A-10: pers:{id}:profile, pref:{id}:store
  ];
  const cmds: Command[] = [...delKeys.map((k) => ["DEL", k]), ["SREM", store.key("accounts"), account.id]];
  const replies = await store.pipeline(cmds);
  const keys = replies.slice(0, delKeys.length).reduce<number>((n, r) => n + (typeof r === "number" ? r : 0), 0);
  return { username: account.username, keys, line: `deleted  ${account.username} (${keys} keys)` };
}

// ---------------------------------------------------------------------------------------- onboard

/** "Ime P." -> "ImeP"; keeps diacritics ("Nina Š." -> "NinaŠ"). */
export function deriveUsername(display: string): string {
  return validateUsername(display.replace(/[\s.]+/g, ""));
}

export const defaultOutDir = () => join(homedir(), ".sparko-secrets");

export function resolveOnboardDir(outDir: string | undefined, username: string, repoRoot = process.cwd(), now = new Date()): string {
  const base = resolve(outDir ?? defaultOutDir());
  assertOutsideRepo(base, repoRoot, "--out-dir");
  const dir = join(base, `${username}-${timestamp(now)}`);
  if (existsSync(dir)) throw new UsageError(`Refusing to overwrite existing directory: ${dir}`);
  return dir;
}

export function buildCredentialsText(p: { username: string; password: string; url: string; role?: string; generated?: Date }): string {
  return [
    "SPARko credentials - onboard",
    `Generated: ${(p.generated ?? new Date()).toISOString()}`,
    "CONFIDENTIAL. Send only to the named person, then delete this file.",
    "",
    `Username: ${p.username}`,
    `Role: ${p.role ?? "reviewer"}`,
    `Password: ${p.password}`,
    `Activation URL: ${p.url}`,
    "",
  ].join("\n");
}

export const DEFAULT_CONTACT = "[ime in e-pošta skrbnika]";

export function buildEmailText(p: { username: string; password: string; url: string; baseUrl: string; contact?: string }): string {
  return [
    "Zadeva: Dostop do aplikacije SPARko – osebno povabilo",
    "",
    "Pozdravljeni,",
    "",
    "vabimo vas k preizkusu aplikacije SPARko, digitalnega pomočnika za SPAR-ove kataloge. V njej lahko brskate po katalogih, iščete izdelke in akcije, se pogovarjate s pomočnikom Sparko in izdelke shranjujete v razdelek Moj katalog.",
    "",
    "Prvi vstop (povezava deluje samo enkrat):",
    p.url,
    "",
    "Za poznejše prijave:",
    `Naslov: ${p.baseUrl}`,
    `Uporabniško ime: ${p.username}`,
    `Geslo: ${p.password}`,
    "",
    "Pomembno glede brskalnika: dostop se veže na brskalnik, v katerem prvič odprete povezavo. Povezave ne odpirajte v zasebnem (incognito) oknu. Iz drugega brskalnika ali naprave prijava ne bo delovala. Če zamenjate brskalnik ali izbrišete piškotke, bo potrebna ponastavitev dostopa.",
    "",
    "Pozneje se v aplikacijo vračate na običajnem naslovu z uporabniškim imenom in geslom. Seja po 24 urah poteče, nato se ponovno prijavite v istem brskalniku.",
    "",
    "Zasebnost in zaupnost: aplikacija je v preizkusni fazi in je zaupna. Prosimo, da povezave, gesla in posnetkov zaslona ne delite z drugimi. Za statistiko obiskov beležimo le število in čas obiskov.",
    "",
    `Za vprašanja ali ponastavitev dostopa se obrnite na: ${p.contact?.trim() || DEFAULT_CONTACT}.`,
    "",
    "Lep pozdrav",
  ].join("\n");
}

/** Sedem client format (as used for NinaŠ): short Slovenian email, written with a UTF-8 BOM by onboardReviewer. */
export function buildSedemEmailText(p: { username: string; password: string; url: string; baseUrl: string }): string {
  return [
    "Zadeva: SPARko – osebni dostop do aplikacije",
    "",
    "Pozdravljeni!",
    "",
    "Za vpogled v predstavitveno aplikacijo SPARko smo vam pripravili osebni dostop.",
    "",
    "Vaši prijavni podatki:",
    "",
    `Aktivacijska povezava: ${p.url}`,
    `Uporabniško ime: ${p.username}`,
    `Geslo: ${p.password}`,
    "",
    "Aktivacijska povezava je namenjena samo prvi prijavi. Dostop se ob aktivaciji poveže z brskalnikom, v katerem povezavo odprete.",
    "",
    "Priporočamo, da povezavo odprete na telefonu, neposredno v brskalniku Chrome ali Safari, saj je aplikacija optimizirana predvsem za mobilne naprave. Ne uporabljajte zasebnega načina ali brskalnika znotraj e-poštne aplikacije.",
    "",
    "Po prvi prijavi lahko aplikacijo ponovno odprete na:",
    "",
    `${p.baseUrl}/`,
    "",
    "Za naslednje obiske uporabite isti brskalnik na isti napravi. Po izteku prijave ponovno vnesete uporabniško ime in geslo.",
    "",
    "Dostop je oseben in ga ni mogoče uporabljati v drugih brskalnikih ali napravah. V primeru težav nam sporočite, da vam ponastavimo dostop.",
    "",
    "Lep pozdrav,",
    "Ekipa Sedem d.o.o.",
    "",
  ].join("\r\n");
}

export type OnboardLayout = "dir" | "flat";

const ymd = (d: Date) => timestamp(d).slice(0, 8);

/** Flat layout: <outDir>/sparko-<user>-credentials-<YYYYMMDD>.txt and sparko-<user>-email-<YYYYMMDD>.txt; never overwrites. */
export function resolveFlatPaths(outDir: string | undefined, username: string, repoRoot = process.cwd(), now = new Date()) {
  const base = resolve(outDir ?? defaultOutDir());
  assertOutsideRepo(base, repoRoot, "--out-dir");
  const credentials = join(base, `sparko-${username}-credentials-${ymd(now)}.txt`);
  const email = join(base, `sparko-${username}-email-${ymd(now)}.txt`);
  for (const f of [credentials, email]) if (existsSync(f)) throw new UsageError(`Refusing to overwrite existing file: ${f}`);
  return { base, credentials, email };
}

export type OnboardOptions = {
  reviewer: string;
  /** "dir" (default): <user>-<ts>/credentials.txt + email.txt. "flat": Sedem/NinaŠ file names and email template. */
  layout?: OnboardLayout;
  username?: string;
  baseUrl?: string;
  outDir?: string;
  contact?: string;
  repoRoot?: string;
  hash?: HashParams;
  now?: Date;
};
export type OnboardResult = { username: string; dir: string; files: string[] };

/** Provisions exactly one reviewer (never rotates) and writes the credentials + email files (never overwrites). */
export async function onboardReviewer(store: Store, o: OnboardOptions): Promise<OnboardResult> {
  const username = o.username ? validateUsername(o.username) : deriveUsername(o.reviewer);
  const baseUrl = validateBaseUrl(o.baseUrl ?? DEFAULT_BASE_URL);
  const now = o.now ?? new Date();
  const layout = o.layout ?? "dir";
  if (layout !== "dir" && layout !== "flat") throw new UsageError(`Unknown --layout "${String(layout)}" (dir | flat).`);
  const flat = layout === "flat" ? resolveFlatPaths(o.outDir, username, o.repoRoot, now) : null;
  const dir = flat ? flat.base : resolveOnboardDir(o.outDir, username, o.repoRoot, now);
  if (await findAccountByUsername(store, username)) throw new UsageError(`Account already exists: ${username} (onboard never rotates).`);
  const password = generatePassword();
  const account = await createAccount(store, { username, role: "reviewer", passwordHash: await hashPassword(password, o.hash) });
  if (!account) throw new UsageError(`Account already exists: ${username} (onboard never rotates).`);
  const token = await issueActivationToken(store, account);
  const url = `${baseUrl}/aktivacija?token=${token}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (flat) {
    writeFileSync(flat.credentials, renderFile("create", [{ account, password, token }], baseUrl), { mode: 0o600, flag: "wx" });
    writeFileSync(flat.email, "\uFEFF" + buildSedemEmailText({ username: account.username, password, url, baseUrl }), { mode: 0o600, flag: "wx" });
    return { username: account.username, dir, files: [flat.credentials, flat.email] };
  }
  const files = [join(dir, "credentials.txt"), join(dir, "email.txt")];
  writeFileSync(files[0], buildCredentialsText({ username: account.username, password, url, generated: now }), { mode: 0o600, flag: "wx" });
  writeFileSync(files[1], buildEmailText({ username: account.username, password, url, baseUrl, contact: o.contact }), { mode: 0o600, flag: "wx" });
  return { username: account.username, dir, files };
}
