/**
 * S7 clock (docs/s7/CONTRACTS.md §1). The ONLY place that reads the wall clock or a test override to decide "today".
 *
 * - Server: `serverNow()` = the real instant, or the instant from the server-only env `SPARKO_TEST_NOW`
 *   (ISO instant, or `YYYY-MM-DD` = 12:00 Europe/Ljubljana of that day). The override is IGNORED when
 *   `VERCEL_ENV === "production"`, so no env value can move the production clock, and in any other production build
 *   unless `SPARKO_TEST_CLOCK=1` is also set (E2E only; L5). There is no `NEXT_PUBLIC_` date
 *   override any more (the former NEXT_PUBLIC_SPARKO_DEMO_DATE is removed).
 * - Client: the server computes `today` once per request ((app)/layout.tsx) and hands it to the client
 *   (`ServerDayProvider` installs it with `installClientToday`). Client code never uses its own clock to decide validity.
 *
 * Client-safe module: it imports nothing server-only; in the browser `process.env.SPARKO_TEST_NOW` is undefined.
 */
import { isIsoDate, ljubljanaDay, type IsoDate } from "./offerPhase";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * L5 (S7 review A): may `SPARKO_TEST_NOW` move the clock in this environment? Fail-closed for production builds:
 * - never on Vercel production (`VERCEL_ENV === "production"`), whatever else is set;
 * - Vercel preview/development deployments: yes (unchanged);
 * - a production build anywhere else (`NODE_ENV === "production"`, e.g. `next start` on another host): only with the
 *   explicit companion opt-in `SPARKO_TEST_CLOCK=1`, which only the Playwright E2E server sets (playwright.config.ts);
 * - dev / test (`NODE_ENV` not "production"): yes.
 */
function testClockAllowed(env: Record<string, string | undefined>): boolean {
  if (env.VERCEL_ENV === "production") return false;
  if (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development") return true;
  if (env.NODE_ENV === "production") return (env.SPARKO_TEST_CLOCK ?? "").trim() === "1";
  return true;
}

/** Parsed `SPARKO_TEST_NOW`, or null when unset, invalid, or not allowed here (see `testClockAllowed`). */
function overrideInstant(env: Record<string, string | undefined> = process.env): Date | null {
  if (!testClockAllowed(env)) return null;
  const raw = (env.SPARKO_TEST_NOW ?? "").trim();
  if (!raw) return null;
  if (isIsoDate(raw)) return new Date(`${raw}T11:00:00Z`); // 12:00 (winter) / 13:00 (summer) in Ljubljana: same day
  if (!INSTANT.test(raw)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** True when the server clock is overridden by `SPARKO_TEST_NOW` (never in production). */
export function isClockOverridden(env: Record<string, string | undefined> = process.env): boolean {
  return overrideInstant(env) !== null;
}

/** Server "now": the real instant, or the `SPARKO_TEST_NOW` instant outside production. */
export function serverNow(env: Record<string, string | undefined> = process.env): Date {
  return overrideInstant(env) ?? new Date();
}

/** Server "today" in Europe/Ljubljana. */
export function serverToday(env: Record<string, string | undefined> = process.env): IsoDate {
  return ljubljanaDay(serverNow(env));
}

let clientDay: IsoDate | null = null;

/**
 * Browser only: install the server's `today` for this page load. Ignored on the server (module state is shared between
 * requests there; server code reads `serverToday()` directly) and for anything that is not a real date.
 */
export function installClientToday(day: string | null | undefined): void {
  if (typeof window === "undefined" || !isIsoDate(day)) return;
  clientDay = day;
}

/** Test helper: forget the installed client day. */
export function resetClientTodayForTests(): void {
  clientDay = null;
}

/**
 * "Today" for date-only decisions anywhere: the installed server day in the browser, else `serverToday()`
 * (on the server always; in the browser only before the shell installed the server day).
 */
export function today(): IsoDate {
  if (typeof window !== "undefined" && clientDay) return clientDay;
  return serverToday();
}

/**
 * Browser only, a TRIGGER and never a decision: the browser's own calendar day (Europe/Ljubljana) when it differs from
 * the day the browser saw last, else null. A tab left open over midnight uses it to ask the server for the real "today"
 * again (AppShell -> router.refresh()); validity is still decided only from the server's day.
 */
export function browserDayMoved(seen: IsoDate, now: Date = new Date()): IsoDate | null {
  const day = ljubljanaDay(now);
  return day === seen ? null : day;
}

/** A safe instant inside a day (12:00 Ljubljana in winter) for helpers that take a `now: Date`. */
export function dayToDate(day: IsoDate): Date {
  return new Date(`${day}T11:00:00Z`);
}

/** "Testni datum: 9. 12. 2026" while the server clock is overridden (never in production), else null. */
export function testClockLabel(env: Record<string, string | undefined> = process.env): string | null {
  if (!isClockOverridden(env)) return null;
  const [y, m, d] = serverToday(env).split("-").map(Number);
  return `Testni datum: ${d}. ${m}. ${y}`;
}
