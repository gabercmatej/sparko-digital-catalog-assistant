/**
 * Promo calendar: which offers are "current" and which promos are "upcoming" relative to a reference date.
 * Pure, client-safe (no server-only imports), `now` injectable for tests.
 *
 * DATE MODEL (S7, CONTRACTS §1). The reference date is "today" from src/lib/clock.ts: the server's Europe/Ljubljana
 * day (optionally the server-only test clock SPARKO_TEST_NOW, ignored in production), handed to the browser by the
 * signed-in shell. No clamping: after the last catalog expires nothing is current. Windows and phases come from the
 * pure contract module src/lib/offerPhase.ts (resolveWindow / phaseOf / printedStatus); nothing here re-implements them.
 * The six catalogs overlap and each offer carries its own printed validity (general catalog dates, page
 * exceptions such as »strani 22–27 do 10. 11.«, or dates printed on the offer).
 * Current = the offer's own validity window contains the reference date. Past offers stay browsable in the leaflets
 * and are labelled "Pretekla ponudba" / "Ponudba je potekla" (offerStatus.ts).
 * Upcoming = promo starts after the reference date.
 */
import { catalogs, getCatalog, getPlacements, offers } from "./catalog";
import { today } from "./clock";
import { ljubljanaDay, printedStatus, resolveWindow, type ResolvedWindow } from "./offerPhase";
import { upcomingPeriod } from "./futurePromos";
import type { FuturePromo, Offer } from "./types";

/** ISO date (YYYY-MM-DD) of the instant in Europe/Ljubljana. */
export function ljubljanaDate(now: Date): string {
  return ljubljanaDay(now);
}

/** The reference "today": the day of an explicit `now` (tests, chat turns), else clock.today() (server day). */
export function referenceDate(now?: Date): string {
  return now ? ljubljanaDay(now) : today();
}

/** True when at least one offer is valid on the reference date. */
export function hasCurrentOffers(now?: Date): boolean {
  return offers.some((o) => isOfferCurrent(o, now));
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Validity window of an offer (offerPhase.resolveWindow): its own printed dates, else the catalog page exception of its
 * placement page, else its catalog's general validity.
 */
export function offerWindow(o: Offer): ResolvedWindow | null {
  const c = getCatalog(o.catalogId);
  return resolveWindow({ offer: o.validity, pdfPage: offerPage(o), pageRules: c?.pageRules, catalog: c });
}

function offerPage(o: Offer): number | null {
  const pl = getPlacements(o.id).find((p) => p.catalogId === o.catalogId);
  return pl ? pl.pdfPageNumber : null;
}

/** True when the offer is valid on the reference date. */
export function isOfferCurrent(o: Offer, now?: Date): boolean {
  const w = offerWindow(o);
  return !!w && printedStatus(w, referenceDate(now)) === "current";
}

/** True when the promo starts after the reference date (and so is not part of the current week). */
export function isPromoUpcoming(p: Pick<FuturePromo, "validFrom">, now?: Date): boolean {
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
