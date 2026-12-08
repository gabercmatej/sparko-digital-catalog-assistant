/**
 * Which stores an offer/catalog applies to, from the PRINTED restriction notes only. Never implies stock:
 * "applies" means the promotion is valid in that store format, not that the product is on the shelf.
 * National offers are never hidden; restricted ones are labelled. Pure, client-safe.
 */
import type { StoreRecord } from "./types";

export type OfferScope =
  | "national"
  | "interspar_only"
  | "interspar_and_hypermarkets"
  | "despar_koper_only"
  | "online_only"
  | "limited_unspecified";

export type StoreMatch = "applies" | "not_at_this_store" | "unknown";

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

export type ScopeInput = { retailer?: string | null; catalogAvailability?: string | null; offerNote?: string | null };

/** Classifies the printed restriction (offer note first, then the catalog-wide note, then the retailer). */
export function offerScope(i: ScopeInput): OfferScope {
  const text = fold([i.offerNote, i.catalogAvailability].filter(Boolean).join(" | "));
  if (/despar koper/.test(text) || i.retailer === "despar") return "despar_koper_only";
  if (/interspar\w* in hipermarket/.test(text)) return "interspar_and_hypermarkets";
  if (/interspar/.test(text) || i.retailer === "interspar") return "interspar_only";
  if (/spletn/.test(text) || i.retailer === "spar-online") return "online_only";
  if (/ni na voljo v vseh|samo v (nekaterih|izbranih)/.test(text)) return "limited_unspecified";
  return "national";
}

export const OFFER_SCOPE_LABEL: Record<OfferScope, string | null> = {
  national: null,
  interspar_only: "Samo v INTERSPAR",
  interspar_and_hypermarkets: "V INTERSPAR in hipermarketih SPAR",
  despar_koper_only: "Samo DESPAR Koper",
  online_only: "Samo v spletni trgovini",
  limited_unspecified: "Ni na voljo v vseh trgovinah",
};

/** The verified DESPAR Koper record (the only store a DESPAR Koper offer is valid in). */
export const DESPAR_KOPER_STORE_ID = "despar-koper-ankaranska-2";

export function scopeAtStore(scope: OfferScope, store: Pick<StoreRecord, "storeId" | "format"> | null): StoreMatch {
  if (!store) return "unknown";
  switch (scope) {
    case "national":
      // National catalogs also cover franchise partners, but assortment differs by store size: not "applies".
      return store.format === "DESPAR" ? "unknown" : "applies";
    case "interspar_only":
      return store.format === "INTERSPAR" ? "applies" : "not_at_this_store";
    case "interspar_and_hypermarkets":
      // We do not know which SPAR stores count as hypermarkets.
      return store.format === "INTERSPAR" ? "applies" : store.format === "SPAR" ? "unknown" : "not_at_this_store";
    case "despar_koper_only":
      return store.storeId === DESPAR_KOPER_STORE_ID ? "applies" : "not_at_this_store";
    case "online_only":
      return "not_at_this_store";
    default:
      return "unknown";
  }
}

/** Short explanation for the preferred-store context; always disclaims stock. */
export function storeMatchText(m: StoreMatch, storeName: string): string {
  if (m === "applies") return `Akcija velja tudi v trgovini ${storeName}; zaloge v trgovini ne poznamo.`;
  if (m === "not_at_this_store") return `Akcija ne velja v trgovini ${storeName}.`;
  return `Ni znano, ali akcija velja v trgovini ${storeName}.`;
}
