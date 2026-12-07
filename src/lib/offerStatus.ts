/**
 * Human status of offers and catalogs relative to the reference date (promoCalendar): current / expired /
 * upcoming, and the compact validity line of a Home catalog card ("21. 10. – 27. 10. 2026" + "Del ponudbe do 3. 11.").
 * Pure and client-safe.
 */
import { formatDate, formatPeriod, formatShortDate, getCatalog, isHistoricalProduct, getPrimaryOffer, validityText } from "./catalog";
import { isRetained, offerPhase } from "./catalogRetention";
import { latestValidTo, printedStatus } from "./offerPhase";
import { offerWindow, referenceDate } from "./promoCalendar";
import type { Catalog, Offer, ViewerCatalog } from "./types";

export type OfferState = "current" | "expired" | "upcoming";

export function offerState(o: Offer, now?: Date): OfferState {
  const w = offerWindow(o);
  return w ? printedStatus(w, referenceDate(now)) : "expired";
}

export function productOfferState(productId: string, now?: Date): OfferState | null {
  const o = getPrimaryOffer(productId);
  return o ? offerState(o, now) : null;
}

/**
 * Short status line for a product card / saved row, or null for a current offer. A retained expired offer
 * (client-testing policy) shows its catalog and printed validity, never "current".
 */
export function offerStatusText(o: Offer, now?: Date): string | null {
  const st = offerState(o, now);
  const w = offerWindow(o);
  if (st === "current" || !w) return null;
  if (st === "upcoming") return `Velja od ${formatDate(w.from)}`;
  const cat = getCatalog(o.catalogId);
  if (offerPhase(o, now) === "expired-retained") return `Cena iz kataloga${cat ? ` ${cat.title}` : ""}, veljavnost do ${formatDate(w.to)}`;
  const historical = isHistoricalProduct(o.productId);
  return `${historical ? "Pretekla ponudba" : "Ponudba je potekla"} ${formatDate(w.to)}${cat ? ` (${cat.title})` : ""}`;
}

/**
 * Printed validity sentence of an offer: "Velja 2. 12. 2026–8. 12. 2026 (po katalogu)"; for a retained offer past
 * its printed validity the past tense "Veljalo …" (the dates are never extended, never called current).
 */
export function validityLabel(o: Offer, now?: Date): string {
  const text = validityText(o);
  return offerPhase(o, now) === "expired-retained" ? text.replace(/^Velja\b/, "Veljalo") : text;
}

/** Validity of a catalog as shown on its Home card and in the leaflet switcher. */
export type CatalogValidity = {
  /** General printed period, e.g. "21. 10. – 27. 10. 2026". */
  period: string;
  /** Compact second line: the part still valid ("Del ponudbe do 3. 11.") or a restriction, else null. */
  extra: string | null;
  /** current: general period runs; partial: general period over, some pages still valid; expired; upcoming. */
  state: "current" | "partial" | "expired" | "upcoming";
  /** True for an expired catalog kept user-facing by the client-testing retention policy. */
  retained?: boolean;
};

export function catalogValidity(c: Pick<Catalog | ViewerCatalog, "id" | "validFrom" | "validTo" | "pageRules"> & { historical?: boolean }, now?: Date): CatalogValidity {
  const ref = referenceDate(now);
  const period = formatPeriod(c.validFrom, c.validTo);
  if (c.historical) return { period, extra: "Pretekli katalog", state: "expired" };
  const general = printedStatus({ from: c.validFrom, to: c.validTo }, ref);
  if (general === "upcoming") return { period, extra: `Velja od ${formatShortDate(c.validFrom)}`, state: "upcoming" };
  const longest = (c.pageRules ?? []).map((r) => r.to).filter((to) => to > c.validTo).sort().reverse()[0];
  if (general === "current") return { period, extra: longest ? `Del ponudbe do ${formatShortDate(longest)}` : null, state: "current" };
  const running = (c.pageRules ?? []).filter((r) => printedStatus(r, ref) === "current").map((r) => r.to).sort().reverse()[0];
  if (running) return { period, extra: `Del ponudbe do ${formatShortDate(running)}`, state: "partial" };
  if (isRetained(c.id)) return { period, extra: `Veljalo do ${formatShortDate(lastDay(c))}`, state: "expired", retained: true };
  return { period, extra: "Ponudba je potekla", state: "expired" };
}

/** Last printed day of a catalog: its general validTo or a later page exception. */
function lastDay(c: Pick<Catalog | ViewerCatalog, "validFrom" | "validTo" | "pageRules">): string {
  return latestValidTo([{ from: c.validFrom, to: c.validTo }, ...(c.pageRules ?? [])]) ?? c.validTo;
}

/** Sort key of a catalog card: current, partial, upcoming, then expired (retained before others). */
export function catalogStateRank(v: CatalogValidity): number {
  return v.state === "current" ? 0 : v.state === "partial" ? 1 : v.state === "upcoming" ? 2 : v.retained ? 3 : 4;
}
