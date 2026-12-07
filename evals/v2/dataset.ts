/**
 * Dataset oracle for scorer v2 (Lead 5, S7). Reads the LIVE src/data/catalog.json directly (never through the engine's
 * catalog/pricing modules) and recomputes everything the scorer needs: offer lookup, validity window and phase on a
 * clock (CONTRACTS §1 precedence: offer -> page rule -> catalog), card / no-card prices and basket totals.
 *
 * Independence: the only src/ import is the retention POLICY (config data, not engine logic).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG_RETENTION } from "../../src/config/catalogRetention";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATASET_PATH = join(REPO_ROOT, "src", "data", "catalog.json");

export type DsOffer = {
  id: string;
  productId: string;
  catalogId: string;
  priceCents: number;
  priceUnit: string;
  priceKind: string;
  regularPriceCents: number | null;
  discountPercent: number | null;
  unitPrice: { cents: number; per: string } | null;
  conditions: { spPlusRequired: boolean; couponRequired: boolean; note: string | null };
  validity: { status: string; from: string | null; to: string | null };
  availability: { restricted: boolean; note: string | null };
};
export type DsProduct = { id: string; name: string; brand: string | null; descriptor?: string | null; packSize: string | null; categories: string[]; aliases: string[] };
export type DsCatalog = { id: string; title: string; validFrom: string; validTo: string; pageRules: { pdfPages: number[]; from: string; to: string }[] };
export type DsPlacement = { offerId: string; catalogId: string; pdfPageNumber: number };
export type DsRecipe = { id: string };
export type Phase = "upcoming" | "current" | "expired-retained" | "expired";

export type Dataset = {
  sha256: string;
  catalogs: DsCatalog[];
  products: DsProduct[];
  offers: DsOffer[];
  recipes: DsRecipe[];
  offer(id: string): DsOffer | undefined;
  product(id: string): DsProduct | undefined;
  catalog(id: string): DsCatalog | undefined;
  offersOfProduct(productId: string): DsOffer[];
  window(offerId: string): { from: string; to: string; source: "offer" | "page_rule" | "catalog" } | null;
  phase(offerId: string, clock: string): Phase;
  retained(catalogId: string): boolean;
};

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const usable = (w: { from?: string | null; to?: string | null } | null | undefined): w is { from: string; to: string } =>
  !!w && typeof w.from === "string" && typeof w.to === "string" && ISO.test(w.from) && ISO.test(w.to) && w.from <= w.to;

export function loadDataset(path: string = DATASET_PATH): Dataset {
  const raw = readFileSync(path);
  const json = JSON.parse(raw.toString("utf8")) as { catalogs: DsCatalog[]; products: DsProduct[]; offers: DsOffer[]; placements: DsPlacement[]; recipes?: DsRecipe[] };
  const offerById = new Map(json.offers.map((o) => [o.id, o]));
  const productById = new Map(json.products.map((p) => [p.id, p]));
  const catalogById = new Map(json.catalogs.map((c) => [c.id, c]));
  const byProduct = new Map<string, DsOffer[]>();
  for (const o of json.offers) byProduct.set(o.productId, [...(byProduct.get(o.productId) ?? []), o]);
  const pageOf = new Map<string, number>();
  for (const pl of json.placements) if (!pageOf.has(pl.offerId)) pageOf.set(pl.offerId, pl.pdfPageNumber);
  const ids = new Set(json.catalogs.map((c) => c.id));
  const active = CATALOG_RETENTION.enabled && CATALOG_RETENTION.retainedCatalogIds.some((id) => ids.has(id));
  const retained = (catalogId: string) => active && CATALOG_RETENTION.retainedCatalogIds.includes(catalogId) && ids.has(catalogId);

  const window: Dataset["window"] = (offerId) => {
    const o = offerById.get(offerId);
    if (!o) return null;
    if (usable(o.validity)) return { from: o.validity.from!, to: o.validity.to!, source: "offer" };
    const c = catalogById.get(o.catalogId);
    const page = pageOf.get(offerId);
    const rule = page != null ? c?.pageRules?.find((r) => r.pdfPages.includes(page) && usable(r)) : undefined;
    if (rule) return { from: rule.from, to: rule.to, source: "page_rule" };
    if (c && usable({ from: c.validFrom, to: c.validTo })) return { from: c.validFrom, to: c.validTo, source: "catalog" };
    return null;
  };
  return {
    sha256: createHash("sha256").update(raw).digest("hex"),
    catalogs: json.catalogs,
    products: json.products,
    offers: json.offers,
    recipes: json.recipes ?? [],
    offer: (id) => offerById.get(id),
    product: (id) => productById.get(id),
    catalog: (id) => catalogById.get(id),
    offersOfProduct: (pid) => byProduct.get(pid) ?? [],
    window,
    phase(offerId, clock) {
      const w = window(offerId);
      if (w && clock < w.from) return "upcoming";
      if (w && clock <= w.to) return "current";
      const o = offerById.get(offerId);
      return o && retained(o.catalogId) ? "expired-retained" : "expired";
    },
    retained,
  };
}

/** True when the shelf price needs a card or coupon (the "with card" price). */
export const needsCard = (o: DsOffer) => o.conditions.spPlusRequired || o.conditions.couponRequired;

/** Price a shopper pays per pack: the printed price with a card, the regular price without one (null = unknown). */
export function payCents(o: DsOffer, withCard: boolean): number | null {
  if (withCard || !needsCard(o)) return o.priceCents;
  return o.regularPriceCents;
}

export type Line = { offerId: string; packs: number };
export type Totals = { withCard: number; withoutCard: number | null; regular: number | null; savings: number | null };

/** Recomputed basket totals (integer cents). withoutCard is null when any card-only line has no known regular price. */
export function basketTotals(ds: Dataset, lines: readonly Line[]): Totals {
  let withCard = 0;
  let withoutCard: number | null = 0;
  let regular: number | null = 0;
  for (const l of lines) {
    const o = ds.offer(l.offerId);
    if (!o) throw new Error(`unknown offer ${l.offerId}`);
    withCard += o.priceCents * l.packs;
    const nc = payCents(o, false);
    withoutCard = withoutCard == null || nc == null ? null : withoutCard + nc * l.packs;
    const reg = o.regularPriceCents ?? (needsCard(o) ? null : o.priceCents);
    regular = regular == null || reg == null ? null : regular + reg * l.packs;
  }
  return { withCard, withoutCard, regular, savings: regular == null ? null : regular - withCard };
}

/** Lowercase, no diacritics, single spaces. */
export function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}

export function productLabel(p: DsProduct): string {
  return [p.brand, p.name, p.packSize].filter(Boolean).join(" ");
}

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}
