/**
 * Opening-hours logic in Europe/Ljubljana, whatever the device/server time zone.
 *
 * Honesty rules:
 *  - unknown regular hours            -> state "unknown"
 *  - special hours not verified for the day (specialVerifiedThrough missing or earlier) -> "unknown",
 *    even if the regular hours would say open (holidays/closures may apply);
 *  - Slovenian public holiday without an explicit special entry -> "unknown" (shop opening on holidays is
 *    legally restricted and store-specific).
 * Pure, client-safe.
 */
import { WEEKDAYS, type StoreHours, type TimeRange, type Weekday, type WeeklyHours } from "./types";

export const STORE_TIME_ZONE = "Europe/Ljubljana";

const PARTS = new Intl.DateTimeFormat("en-GB", {
  timeZone: STORE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hourCycle: "h23",
});

const WD: Record<string, Weekday> = { Mon: "mon", Tue: "tue", Wed: "wed", Thu: "thu", Fri: "fri", Sat: "sat", Sun: "sun" };

export type LocalMoment = { date: string; weekday: Weekday; minutes: number };

/** Wall-clock date/time in Ljubljana for an instant. */
export function ljubljanaMoment(instant: Date): LocalMoment {
  const p: Record<string, string> = {};
  for (const x of PARTS.formatToParts(instant)) p[x.type] = x.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: WD[p.weekday],
    minutes: Number(p.hour) * 60 + Number(p.minute),
  };
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;

export function isTime(s: string): boolean {
  return TIME_RE.test(s);
}

export function toMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
}

export function isValidRange(r: TimeRange): boolean {
  return isTime(r.open) && isTime(r.close) && r.open !== "24:00" && toMinutes(r.close) > toMinutes(r.open);
}

/** Anonymous Gregorian algorithm (Meeus/Jones/Butcher). Returns "YYYY-MM-DD". */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Work-free public holidays in Slovenia (Zakon o praznikih in dela prostih dnevih), incl. Easter-based ones. */
export function slovenianHolidays(year: number): Map<string, string> {
  const y = String(year);
  const easter = easterSunday(year);
  const list: [string, string][] = [
    [`${y}-01-01`, "novo leto"],
    [`${y}-01-02`, "novo leto"],
    [`${y}-02-08`, "Prešernov dan"],
    [easter, "velika noč"],
    [addDays(easter, 1), "velikonočni ponedeljek"],
    [`${y}-04-27`, "dan upora proti okupatorju"],
    [`${y}-05-01`, "praznik dela"],
    [`${y}-05-02`, "praznik dela"],
    [addDays(easter, 49), "binkošti"],
    [`${y}-06-25`, "dan državnosti"],
    [`${y}-08-15`, "Marijino vnebovzetje"],
    [`${y}-10-31`, "dan reformacije"],
    [`${y}-11-01`, "dan spomina na mrtve"],
    [`${y}-12-25`, "božič"],
    [`${y}-12-26`, "dan samostojnosti in enotnosti"],
  ];
  return new Map(list);
}

export function holidayName(date: string): string | null {
  return slovenianHolidays(Number(date.slice(0, 4))).get(date) ?? null;
}

export type HoursBasis = "special" | "temporary" | "regular" | "none";
export type UnknownReason = "no_hours" | "day_unknown" | "special_unverified" | "holiday_unverified";

export type HoursStatus = {
  state: "open" | "closed" | "unknown";
  reason: UnknownReason | null;
  basis: HoursBasis;
  date: string;
  /** The day's ranges by the best known basis (may be shown as "redni delovni čas" even when state is unknown). */
  ranges: TimeRange[] | null;
  /** Only when state is "open": closing time of the current range. */
  closesAt: string | null;
  /** Only when state is "closed": next opening time later today, if any. */
  opensAt: string | null;
  holiday: string | null;
  note: string | null;
};

function weeklyFor(hours: StoreHours, date: string): { weekly: WeeklyHours | null; basis: HoursBasis; note: string | null } {
  const temp = hours.temporary.find((t) => t.from <= date && date <= t.to);
  if (temp) return { weekly: temp.weekly, basis: "temporary", note: temp.note };
  return { weekly: hours.regular, basis: hours.regular ? "regular" : "none", note: null };
}

function evaluate(ranges: TimeRange[], minutes: number): Pick<HoursStatus, "state" | "closesAt" | "opensAt"> {
  const sorted = [...ranges].sort((a, b) => toMinutes(a.open) - toMinutes(b.open));
  for (const r of sorted) {
    if (minutes >= toMinutes(r.open) && minutes < toMinutes(r.close)) return { state: "open", closesAt: r.close, opensAt: null };
  }
  const next = sorted.find((r) => toMinutes(r.open) > minutes);
  return { state: "closed", closesAt: null, opensAt: next?.open ?? null };
}

export function hoursStatus(hours: StoreHours | null, instant: Date): HoursStatus {
  const now = ljubljanaMoment(instant);
  const holiday = holidayName(now.date);
  const base = { date: now.date, holiday, closesAt: null, opensAt: null };
  if (!hours) return { ...base, state: "unknown", reason: "no_hours", basis: "none", ranges: null, note: null };

  const special = hours.special.find((s) => s.date === now.date);
  if (special) return { ...base, ...evaluate(special.ranges, now.minutes), reason: null, basis: "special", ranges: special.ranges, note: special.note };

  const { weekly, basis, note } = weeklyFor(hours, now.date);
  const ranges = weekly ? weekly[now.weekday] : null;
  if (!ranges) return { ...base, state: "unknown", reason: weekly ? "day_unknown" : "no_hours", basis, ranges: null, note };
  if (holiday) return { ...base, state: "unknown", reason: "holiday_unverified", basis, ranges, note };
  if (!hours.specialVerifiedThrough || hours.specialVerifiedThrough < now.date) {
    return { ...base, state: "unknown", reason: "special_unverified", basis, ranges, note };
  }
  return { ...base, ...evaluate(ranges, now.minutes), reason: null, basis, ranges, note };
}

export function formatRanges(ranges: TimeRange[] | null): string {
  if (ranges === null) return "ni podatka";
  if (ranges.length === 0) return "zaprto";
  return ranges.map((r) => `${r.open}–${r.close}`).join(", ");
}

export const WEEKDAY_LABEL: Record<Weekday, string> = {
  mon: "ponedeljek",
  tue: "torek",
  wed: "sreda",
  thu: "četrtek",
  fri: "petek",
  sat: "sobota",
  sun: "nedelja",
};

/** One-line Slovenian status; never claims "odprto" unless state is "open". */
export function hoursStatusText(s: HoursStatus): string {
  switch (s.state) {
    case "open":
      return `Odprto${s.closesAt ? ` do ${s.closesAt}` : ""}`;
    case "closed":
      return s.opensAt ? `Zaprto, odpre ob ${s.opensAt}` : "Danes zaprto";
    default:
      if (s.reason === "holiday_unverified") return `Praznik (${s.holiday}): delovni čas ni potrjen`;
      if (s.reason === "special_unverified") return "Današnji delovni čas ni potrjen (možni posebni urniki)";
      return "Delovni čas ni znan";
  }
}

export { WEEKDAYS };
