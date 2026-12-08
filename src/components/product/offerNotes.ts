import { availabilityText, getCatalog } from "@/lib/catalog";
import { offerState, offerStatusText } from "@/lib/offerStatus";
import { OFFER_SCOPE_LABEL, offerScope } from "@/lib/stores/applicability";
import type { Offer } from "@/lib/types";

/**
 * Short store-scope label of an offer ("Samo v INTERSPAR", "Samo DESPAR Koper", ...) from the printed offer note
 * and the catalog's retailer / catalog-wide note; null for national offers. Never implies stock.
 */
export function offerScopeLabel(o: Offer): string | null {
  const catalog = getCatalog(o.catalogId);
  return OFFER_SCOPE_LABEL[
    offerScope({ retailer: catalog?.retailer, catalogAvailability: catalog?.availability, offerNote: availabilityText(o) })
  ];
}

/**
 * Status of an offer for display: `current` offers keep the red price; anything else (expired, historical, not yet
 * valid) gets the muted neutral price plus the status line. `availability` is the printed store restriction, if any;
 * `scope` is the short applicability label (see offerScopeLabel), shown where no printed note exists.
 */
export function offerNotes(o: Offer): { current: boolean; status: string | null; availability: string | null; scope: string | null } {
  return { current: offerState(o) === "current", status: offerStatusText(o), availability: availabilityText(o), scope: offerScopeLabel(o) };
}
