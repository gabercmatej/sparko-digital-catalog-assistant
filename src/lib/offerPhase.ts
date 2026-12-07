/**
 * S7 contract (docs/s7/CONTRACTS.md §1): the ONE definition of "which validity window applies to an offer" and
 * "in which phase is it on a given day". Pure and data-free: no dataset import, no env read, no Date.now().
 * Callers supply `today` (from src/lib/clock.ts) and the retention decision; this module never decides either.
 *
 * Dates are ISO `YYYY-MM-DD` strings in Europe/Ljubljana, compared lexicographically; both window ends are inclusive.
 */

export type IsoDate = string;

/** Unchanged from S6 (src/lib/catalogRetention.ts re-exports this type). */
export type OfferPhase = "upcoming" | "current" | "expired-retained" | "expired";

export type ValidityWindow = { from: IsoDate; to: IsoDate };

/** Where the applied window was printed: on the offer itself, in a page rule, or as the general catalog validity. */
export type WindowSource = "offer" | "page_rule" | "catalog";

export type ResolvedWindow = ValidityWindow & { source: WindowSource };

export type WindowInput = {
  /** The offer's own printed dates; either may be missing. */
  offer?: { from?: IsoDate | null; to?: IsoDate | null } | null;
  /** 1-based PDF page of the offer's placement, when known. */
  pdfPage?: number | null;
  /** Printed page-level exceptions of the catalog. */
  pageRules?: readonly { pdfPages: readonly number[]; from: IsoDate; to: IsoDate }[] | null;
  /** General catalog validity. */
  catalog?: { validFrom: IsoDate; validTo: IsoDate } | null;
};

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is IsoDate {
  if (typeof value !== "string") return false;
  const m = ISO.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function assertIso(value: unknown, what: string): asserts value is IsoDate {
  if (!isIsoDate(value)) throw new RangeError(`${what} must be a real YYYY-MM-DD date`);
}

const LJUBLJANA_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Ljubljana",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The calendar day in Europe/Ljubljana for an instant. The instant is always supplied by the caller. */
export function ljubljanaDay(instant: Date): IsoDate {
  return LJUBLJANA_DAY.format(instant);
}

function usable(w: { from?: IsoDate | null; to?: IsoDate | null } | null | undefined): w is ValidityWindow {
  return !!w && isIsoDate(w.from) && isIsoDate(w.to) && w.from <= w.to;
}

/**
 * The window that applies, by precedence: the offer's own complete dates, else a page rule covering its page,
 * else the general catalog validity. Null when none is usable (never guessed, never extended).
 */
export function resolveWindow(input: WindowInput): ResolvedWindow | null {
  if (usable(input.offer)) return { from: input.offer.from, to: input.offer.to, source: "offer" };
  if (input.pdfPage != null && input.pageRules) {
    const rule = input.pageRules.find((r) => r.pdfPages.includes(input.pdfPage as number) && usable(r));
    if (rule) return { from: rule.from, to: rule.to, source: "page_rule" };
  }
  const c = input.catalog;
  if (c && usable({ from: c.validFrom, to: c.validTo })) return { from: c.validFrom, to: c.validTo, source: "catalog" };
  return null;
}

/**
 * Phase on `today`. `retained` = the offer's catalog is kept by the ACTIVE retention policy (decided by the caller).
 * No window means "not valid today": expired-retained when retained, else expired (same as S6).
 */
export function phaseOf(window: ValidityWindow | null, today: IsoDate, retained: boolean): OfferPhase {
  assertIso(today, "today");
  if (window) {
    if (today < window.from) return "upcoming";
    if (today <= window.to) return "current";
  }
  return retained ? "expired-retained" : "expired";
}

/** Printed validity only (no retention): what `CatalogRepository.windowStatus` reports. */
export function printedStatus(window: ValidityWindow, today: IsoDate): "upcoming" | "current" | "expired" {
  const p = phaseOf(window, today, false);
  return p === "expired-retained" ? "expired" : p;
}

/** Ordering preference when one article has several offers: current, expired-retained, upcoming, expired. */
export function phaseRank(phase: OfferPhase): number {
  return phase === "current" ? 0 : phase === "expired-retained" ? 1 : phase === "upcoming" ? 2 : 3;
}

/** May the offer be shown in the shopping view (lists, search, chat candidates)? Everything except plain expired. */
export function isPhaseListable(phase: OfferPhase): boolean {
  return phase !== "expired";
}

/**
 * May its price enter a basket total / budget calculation? `current` always; `expired-retained` only because the
 * retention policy presents those catalogs as the test assortment (the answer must carry the validity notice).
 * `upcoming` never: it is shown with "velja od <date>" and stays out of today's totals.
 */
export function isPhasePriceable(phase: OfferPhase): boolean {
  return phase === "current" || phase === "expired-retained";
}

/** True when the printed validity has passed on `today`, whatever the retention policy says. Wording must respect it. */
export function isPastPrintedValidity(phase: OfferPhase): boolean {
  return phase === "expired" || phase === "expired-retained";
}

/** The last day on which ANY of the given windows is still valid (cover, page rules and per-offer dates together). */
export function latestValidTo(windows: Iterable<ValidityWindow | null | undefined>): IsoDate | null {
  let max: IsoDate | null = null;
  for (const w of windows) if (usable(w) && (max === null || w.to > max)) max = w.to;
  return max;
}

/** The first day on which any of the given windows starts. */
export function earliestValidFrom(windows: Iterable<ValidityWindow | null | undefined>): IsoDate | null {
  let min: IsoDate | null = null;
  for (const w of windows) if (usable(w) && (min === null || w.from < min)) min = w.from;
  return min;
}
