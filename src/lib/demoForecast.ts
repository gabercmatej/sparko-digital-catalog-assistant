/**
 * DEMO MOCK - simulated "Naslednji teden" forecast. NOT verified data and NOT from any catalog.
 *
 * Every product with a verified primary offer is simulated to be promoted next week, so the assistant
 * can answer "Kdaj bo X znižan?" for any product. The layer is deliberately separate from the verified
 * catalog and invents nothing numeric:
 *  - a product with a structured promo in src/data/future-promos.json shows that promo's price/percent;
 *  - every other product shows NO future price and NO percent - only the period and its (verified) current price.
 * Replace this module (same exports) with a real feed to go live.
 *
 * Gated by the NEXT_PUBLIC_SPARKO_DEMO_FORECAST flag (src/lib/features.ts) and by the real date: no forecast is
 * returned when the flag is off, when the product's verified offer is no longer current, or when the simulated
 * period is not in the future (a stale "next week" must never be shown as upcoming).
 */
import { activeProducts } from "./activeCatalog";
import { getPrimaryOffer } from "./catalog";
import { futurePromosForProduct } from "./futurePromos";
import { isDemoFeatureEnabled } from "./features";
import { isOfferCurrent, isPromoUpcoming, referenceDate, upcomingWindow } from "./promoCalendar";
import type { FuturePromo } from "./types";

/** Discreet label printed on every simulated future offer. */
export const DEMO_FORECAST_LABEL = "Demo napoved";

export type ForecastEntry = {
  productId: string;
  /** The verified current offer (the only source of any price shown for this product). */
  currentOfferId: string;
  /** The simulated promotion period. */
  period: { from: string; to: string };
  /** Structured demo promo (with price/percent) when one exists, else null: then NO future price is shown. */
  promo: FuturePromo | null;
};

/** Forecast of one product, or undefined (no verified current offer, stale period, or the demo flag is off). */
export function forecastFor(productId: string, now: Date = new Date()): ForecastEntry | undefined {
  if (!isDemoFeatureEnabled("forecast")) return undefined;
  const offer = getPrimaryOffer(productId);
  if (!offer || offer.verification.status !== "verified" || !isOfferCurrent(offer, now)) return undefined;
  const promo = futurePromosForProduct(productId).find((p) => isPromoUpcoming(p, now)) ?? null;
  const period = promo ? { from: promo.validFrom, to: promo.validTo } : upcomingWindow();
  if (period.from <= referenceDate(now)) return undefined;
  return { productId, currentOfferId: offer.id, period, promo };
}

/** Forecast of every verified product (editorial order). */
export function allForecasts(now: Date = new Date()): ForecastEntry[] {
  return activeProducts(now).map((p) => forecastFor(p.id, now)).filter((x): x is ForecastEntry => !!x);
}
