/**
 * Slim card projection (S7, R3 W7 / R4 F2): the ONLY catalog shape a client component needs to render a product
 * card, row, tile or saved item. Server code (route handlers, server components) builds it from the full dataset;
 * the client never imports src/data/** to get it.
 *
 * Deliberately excluded: editorial aliases, categories, verification, provenance/evidence, source quotes, identity
 * keys and every historical record that is not itself being shown. Historical cards are projected on demand only.
 *
 * Pure and data-free: no dataset import, no env read, no clock. The phase is optional and only computed when the
 * caller supplies `today` (and the retention decision) — a cached projection without a phase never goes stale.
 */
import { phaseOf, resolveWindow, type IsoDate, type OfferPhase, type WindowSource } from "@/lib/offerPhase";
import type { Catalog, Offer, Placement, Product, ProductImageQuality, Retailer } from "@/lib/types";

function projectImage(image: Product["image"]): NonNullable<ProductCardProjection["image"]> {
  const quality = image.quality ?? "acceptable_source";
  const shown = quality === "verified_clean" || quality === "acceptable_source";
  return { src: shown ? image.src : null, width: image.width, height: image.height, quality };
}

export const CARD_PROJECTION_VERSION = 1 as const;

export type ProductCardProjection = {
  v: typeof CARD_PROJECTION_VERSION;
  productId: string;
  offerId: string;
  name: string;
  brand: string | null;
  line: string | null;
  /** Printed pack text, e.g. "500 g" or "6 x 1,5 l". */
  packSize: string;
  /** quality as in the dataset (absent = legacy record, treated as acceptable_source); src is null for needs_review / missing so a consumer cannot render an unreviewed crop. */
  image: { src: string | null; width: number; height: number; quality: ProductImageQuality } | null;
  price: {
    cents: number;
    unit: Offer["priceUnit"];
    kind: Offer["priceKind"];
    regularCents: number | null;
    discountPercent: number | null;
    unitPrice: { cents: number; per: string } | null;
  };
  conditions: { spPlusRequired: boolean; couponRequired: boolean; note: string | null };
  availability: { restricted: boolean; note: string | null };
  /** Applied printed window (CONTRACTS §1 precedence: offer → page rule → catalog); null when none is printed. */
  validity: { from: IsoDate; to: IsoDate; source: WindowSource } | null;
  /** Present only when the caller passed `today`. */
  phase?: OfferPhase;
  /** Catalog reference; titles and covers come from `toCatalogSummary` (one per catalog, not one per card). */
  catalog: { id: string; retailer: Retailer };
  /** First placement (reading order) of the offer, for "Odpri v katalogu"; null when the offer has none. */
  page: { pdfPageIndex: number; pdfPageNumber: number; printedPageLabel: string | null } | null;
  /** True when the offer comes from a historical (non-live) catalog. */
  historical: boolean;
};

export type CardProjectionInput = {
  product: Product;
  offer: Offer;
  catalog: Catalog;
  /** Placements of this offer, any order. */
  placements?: readonly Placement[];
  historical?: boolean;
  /** Ljubljana day; when given, `phase` is filled. */
  today?: IsoDate;
  /** Retention decision for the offer's catalog (only used with `today`). */
  retained?: boolean;
};

function firstPlacement(list: readonly Placement[] | undefined, offerId: string): Placement | null {
  const own = (list ?? []).filter((p) => p.offerId === offerId);
  if (!own.length) return null;
  return [...own].sort((a, b) => a.pdfPageIndex - b.pdfPageIndex || a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x || a.id.localeCompare(b.id))[0];
}

/** Builds the card projection of one offer. Throws if the offer does not belong to the product or catalog. */
export function toProductCard(input: CardProjectionInput): ProductCardProjection {
  const { product, offer, catalog } = input;
  if (offer.productId !== product.id) throw new Error(`projection: offer ${offer.id} is not an offer of ${product.id}`);
  if (offer.catalogId !== catalog.id) throw new Error(`projection: offer ${offer.id} is not in catalog ${catalog.id}`);
  const placement = firstPlacement(input.placements, offer.id);
  const window = resolveWindow({
    offer: { from: offer.validity.from, to: offer.validity.to },
    pdfPage: placement?.pdfPageNumber ?? null,
    pageRules: catalog.pageRules,
    catalog: { validFrom: catalog.validFrom, validTo: catalog.validTo },
  });
  const card: ProductCardProjection = {
    v: CARD_PROJECTION_VERSION,
    productId: product.id,
    offerId: offer.id,
    name: product.name,
    brand: product.brand ?? null,
    line: product.line ?? null,
    packSize: product.packSize,
    image: product.image ? projectImage(product.image) : null,
    price: {
      cents: offer.priceCents,
      unit: offer.priceUnit,
      kind: offer.priceKind,
      regularCents: offer.regularPriceCents ?? null,
      discountPercent: offer.discountPercent ?? null,
      unitPrice: offer.unitPrice ? { cents: offer.unitPrice.cents, per: offer.unitPrice.per } : null,
    },
    conditions: {
      spPlusRequired: !!offer.conditions.spPlusRequired,
      couponRequired: !!offer.conditions.couponRequired,
      note: offer.conditions.note ?? null,
    },
    availability: { restricted: !!offer.availability?.restricted, note: offer.availability?.note ?? null },
    validity: window,
    catalog: { id: catalog.id, retailer: catalog.retailer },
    page: placement ? { pdfPageIndex: placement.pdfPageIndex, pdfPageNumber: placement.pdfPageNumber, printedPageLabel: placement.printedPageLabel } : null,
    historical: !!input.historical,
  };
  if (input.today) card.phase = phaseOf(window, input.today, !!input.retained);
  return card;
}

/** Projects many offers; skips (and reports) offers whose product or catalog is missing instead of throwing. */
export function toProductCards(
  offers: readonly Offer[],
  lookup: {
    product: (id: string) => Product | undefined;
    catalog: (id: string) => Catalog | undefined;
    placements?: (offerId: string) => readonly Placement[];
    isHistorical?: (catalogId: string) => boolean;
  },
  opts: { today?: IsoDate; retained?: (catalogId: string) => boolean } = {},
): { cards: ProductCardProjection[]; missing: string[] } {
  const cards: ProductCardProjection[] = [];
  const missing: string[] = [];
  for (const offer of offers) {
    const product = lookup.product(offer.productId);
    const catalog = lookup.catalog(offer.catalogId);
    if (!product || !catalog) {
      missing.push(offer.id);
      continue;
    }
    cards.push(
      toProductCard({
        product,
        offer,
        catalog,
        placements: lookup.placements?.(offer.id),
        historical: lookup.isHistorical?.(catalog.id) ?? false,
        today: opts.today,
        retained: opts.retained?.(catalog.id) ?? false,
      }),
    );
  }
  return { cards, missing };
}

/** Per-catalog header data a client needs next to its cards (no pages, no page rules, no products). */
export type CatalogSummary = {
  id: string;
  retailer: Retailer;
  title: string;
  issueLabel: string;
  validFrom: IsoDate;
  validTo: IsoDate;
  pageCount: number;
  historical: boolean;
};

export function toCatalogSummary(catalog: Catalog, historical = false): CatalogSummary {
  return {
    id: catalog.id,
    retailer: catalog.retailer,
    title: catalog.title,
    issueLabel: catalog.issueLabel,
    validFrom: catalog.validFrom,
    validTo: catalog.validTo,
    pageCount: catalog.pageCount,
    historical,
  };
}
