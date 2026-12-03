/**
 * Promo calendar: which offers are "current" and which promos are "upcoming" relative to a reference date.
 * Pure, client-safe (no server-only imports), `now` injectable for tests.
 *
 * DATE MODEL (WP0). The reference date is the REAL date in Europe/Ljubljana, with no clamping: after the last
 * catalog expires nothing is current and the UI/assistant say so honestly ("Trenutno ni aktivnih ponudb"); before
 * the first catalog starts nothing is current either. The only override is the explicit demo flag
 * NEXT_PUBLIC_SPARKO_DEMO_DATE (see src/lib/features.ts), which pins the date and is visibly labelled in the UI.
 * The six catalogs overlap and each offer carries its own printed validity (general catalog dates, page
 * exceptions such as »strani 22–27 do 10. 11.«, or dates printed on the offer).
 * Current = the offer's own validity window contains the reference date. Past offers stay browsable in the leaflets
 * and are labelled "Pretekla ponudba" / "Ponudba je potekla" (offerStatus.ts).
 * Upcoming = promo starts after the reference date.
 */
import { catalogs, getCatalog, offers } from "./catalog";
import { demoReferenceDate } from "./features";
import { upcomingPeriod } from "./futurePromos";
import type { FuturePromo, Offer } from "./types";

/** ISO date (YYYY-MM-DD) of the instant in Europe/Ljubljana. */
const LJUBLJANA_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Ljubljana", year: "numeric", month: "2-digit", day: "2-digit" });

export function ljubljanaDate(now: Date = new Date()): string {
  return LJUBLJANA_DAY.format(now);
}

/** The reference "today": the explicit demo date when configured, else the real Ljubljana date (no clamp). */
export function referenceDate(now: Date = new Date()): string {
  return demoReferenceDate() ?? ljubljanaDate(now);
}

/** True when at least one offer is valid on the reference date. */
export function hasCurrentOffers(now: Date = new Date()): boolean {
  return offers.some((o) => isOfferCurrent(o, now));
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Validity window of an offer: its own dates when printed, else its catalog's. */
export function offerWindow(o: Offer): { from: string; to: string } | null {
  if (o.validity.from && o.validity.to) return { from: o.validity.from, to: o.validity.to };
  const c = getCatalog(o.catalogId);
  return c ? { from: c.validFrom, to: c.validTo } : null;
}

/** True when the offer is valid on the reference date. */
export function isOfferCurrent(o: Offer, now: Date = new Date()): boolean {
  const w = offerWindow(o);
  const ref = referenceDate(now);
  return !!w && w.from <= ref && ref <= w.to;
}

/** True when the promo starts after the reference date (and so is not part of the current week). */
export function isPromoUpcoming(p: Pick<FuturePromo, "validFrom">, now: Date = new Date()): boolean {
  return p.validFrom > referenceDate(now);
}

/** True when the offer is valid on the reference date (alias with a clearer name for list filters). */
export const isOfferActive = isOfferCurrent;

/**
 * The upcoming ("Naslednji teden") period: the period of future-promos.json, else the seven days after
 * the primary catalog's general validTo.
 */
export function upcomingWindow(): { from: string; to: string } {
  if (upcomingPeriod?.from && upcomingPeriod?.to) return { from: upcomingPeriod.from, to: upcomingPeriod.to };
  const end = catalogs[0].validTo;
  return { from: addDays(end, 1), to: addDays(end, 7) };
}
