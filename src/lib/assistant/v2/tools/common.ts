/**
 * Shared plumbing of the V2 catalog tools: ToolResult envelopes, the offer DTO, ledger facts, diet / exclusion
 * text rules and the tool factory (zod parse → asOf check → run, never throws).
 */
import type { z } from "zod";
import type { LedgerFact, ToolContext, ToolDefinition, ToolErr, ToolErrorCode, ToolName, ToolOk, ToolResult } from "@/lib/assistant/v2/contracts";
import { chatArchiveIds, chatCatalogMode, chatFacingCatalog, chatRepository, retentionOn } from "@/lib/assistant/v2/retention";
import { isRetained } from "@/lib/catalogRetention";
import { validityLabel } from "@/lib/offerStatus";
import { getCatalogRepository, isIsoDate, recentFirst, type CatalogModeInfo, type CatalogRepository, type OfferView, type PublicationMeta } from "@/lib/catalog/repository";
import { getKnowledge, hasDiet, valueOf } from "@/lib/catalog/knowledge";
import { derivedUnitPrice, packPrice, unitPrice, type DerivedUnitPrice, type UnitPrice } from "@/lib/pricing";
import { fold } from "@/lib/search/normalize";
import type { PriceUnit, Product } from "@/lib/types";
import type { JsonSchema } from "./schema";

// ---------------------------------------------------------------- envelopes

export function ok<T>(ctx: ToolContext, catalogIds: Iterable<string>, data: T, facts: LedgerFact[], productIds: Iterable<string>, offerIds: Iterable<string>): ToolOk<T> {
  const ids = [...new Set(catalogIds)].sort();
  return {
    ok: true,
    asOf: ctx.asOf,
    source: `catalog:${ids.length ? ids.join(",") : "none"}`,
    data,
    facts: [{ kind: "date", ref: "as_of", iso: ctx.asOf, label: "as_of" }, ...dedupeFacts(facts)],
    productIds: [...new Set(productIds)],
    offerIds: [...new Set(offerIds)],
  };
}

export function err(ctx: ToolContext, code: ToolErrorCode, message: string, hint?: unknown): ToolErr {
  return hint === undefined ? { ok: false, asOf: ctx.asOf, code, message } : { ok: false, asOf: ctx.asOf, code, message, hint };
}

function dedupeFacts(facts: LedgerFact[]): LedgerFact[] {
  const seen = new Set<string>();
  return facts.filter((f) => {
    const k = JSON.stringify(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------- hints

export type PreviousCatalog = { catalog_id: string; title: string; banner: string; valid_from: string; valid_to: string; validity_note: string | null };
export type UpcomingHint = {
  next_catalog: { catalog_id: string; title: string; valid_from: string; valid_to: string } | null;
  /** Latest ended catalog(s) per banner (publication window over before asOf); offers inside may carry other dates. */
  previous_catalogs: PreviousCatalog[];
};

/**
 * Per banner, the most recently ended non-historical publication(s) (window over before asOf; ties kept), newest
 * first. Purely data-driven from the publication list. A mixed catalog (some pages valid past the window) may still
 * hold current offers: the offer window from a tool result, not this list, decides what is valid.
 */
export function previousPublications(pubs: PublicationMeta[], asOf: string): PublicationMeta[] {
  const ended = pubs.filter((p) => chatFacingCatalog(p.id, p.historical) && p.validTo < asOf);
  const lastEnd = new Map<string, string>();
  for (const p of ended) if ((lastEnd.get(p.banner) ?? "") < p.validTo) lastEnd.set(p.banner, p.validTo);
  return ended.filter((p) => lastEnd.get(p.banner) === p.validTo).sort((a, b) => (a.validTo < b.validTo ? 1 : a.validTo > b.validTo ? -1 : a.id.localeCompare(b.id)));
}

export async function upcomingHint(repo: CatalogRepository, asOf: string): Promise<UpcomingHint> {
  const next: PublicationMeta | null = await repo.nextUpcomingPublication(asOf);
  const previous = previousPublications(await repo.listPublications(), asOf);
  return {
    next_catalog: next ? { catalog_id: next.id, title: next.title, valid_from: next.validFrom, valid_to: next.validTo } : null,
    previous_catalogs: previous.map((p) => ({ catalog_id: p.id, title: p.title, banner: p.banner, valid_from: p.validFrom, valid_to: p.validTo, validity_note: p.validityNote ?? null })),
  };
}

/** The most recently ended offer of a product (status expired), as validity facts only (no price). */
export async function previousOfferHint(repo: CatalogRepository, productId: string, name: string, asOf: string) {
  const expired = (await repo.getOffersForProduct(productId, asOf)).filter((v) => v.status === "expired" && !v.historical).sort(recentFirst);
  const v = expired[0];
  return v ? { product_id: productId, name, catalog_id: v.catalog.id, title: v.catalog.title, valid_from: v.window.from, valid_to: v.window.to } : null;
}

/**
 * Null when the turn has offers to talk about (current offers, or archive mode with its latest expired catalogs);
 * otherwise the "nothing valid" error with the next-catalog hint (before the first catalog).
 */
export async function noOffersAtAllError(ctx: ToolContext, repo: CatalogRepository): Promise<ToolErr | null> {
  const mode = await chatCatalogMode(repo, ctx.asOf);
  if (mode.mode === "archive") return null;
  if ((await repo.activeOffers(ctx.asOf)).length > 0) return null;
  return noActiveOffersError(ctx, repo);
}

/** Envelope fields of the catalog mode (contracts.ts): catalogMode always, archive only in archive mode. */
export function modeFields(info: CatalogModeInfo): { catalogMode: "current" | "archive"; archive?: { validFrom: string; validTo: string; catalogIds: string[] } } {
  return info.archive ? { catalogMode: info.mode, archive: { ...info.archive, catalogIds: [...info.archive.catalogIds] } } : { catalogMode: info.mode };
}

export async function noActiveOffersError(ctx: ToolContext, repo: CatalogRepository): Promise<ToolErr> {
  const hint = { ...(await upcomingHint(repo, ctx.asOf)), scope: "none_valid" as const };
  return err(
    ctx,
    "unavailable",
    hint.next_catalog
      ? `No catalog offer is valid on ${ctx.asOf}. The next catalog (${hint.next_catalog.title}) starts on ${hint.next_catalog.valid_from}.`
      : `No catalog offer is valid on ${ctx.asOf} and no upcoming catalog is known.`,
    hint,
  );
}

// ---------------------------------------------------------------- offer DTO and facts

export type OfferDto = {
  offer_id: string;
  catalog_id: string;
  status: "current" | "upcoming" | "expired";
  price_cents: number;
  price_kind: "catalog_price" | "loyalty_price" | "coupon_price";
  /** What price_cents is per: pack, kg, 100g or kos. */
  price_unit: PriceUnit;
  regular_price_cents: number | null;
  discount_percent: number | null;
  unit_price: UnitPrice | null;
  /**
   * Only when unit_price is null and the pack is exactly known: price per piece (count = pieces in the pack) or per
   * kg / l from the pack content. basis "derived" = not printed in the leaflet; say "about … per piece".
   */
  derived_unit_price?: DerivedUnitPrice | null;
  conditions: { spar_plus_required: boolean; coupon_required: boolean; note: string | null };
  valid_from: string;
  valid_to: string;
  restriction: string | null;
  source: { publication_id: string; page: number | null; printed_page_label: string | null };
  /**
   * Retention policy only: an expired offer of a retained catalog. Cite it with this catalog and its printed validity
   * (»Veljalo …«); never call the price current.
   */
  catalog_title?: string;
  validity_label?: string;
};

export type ProductDto = {
  product_id: string;
  name: string;
  brand: string | null;
  pack: string;
  attributes: { descriptor: string | null; quantity: { amount: number; unit: string } | null; categories: string[]; identity_key: string };
};

export function productDto(p: Product): ProductDto {
  return {
    product_id: p.id,
    name: p.name,
    brand: p.brand,
    pack: p.packSize,
    attributes: { descriptor: p.descriptor, quantity: p.quantity, categories: p.categories, identity_key: p.identityKey },
  };
}

export async function offerDto(repo: CatalogRepository, v: OfferView): Promise<OfferDto> {
  const placements = await repo.getPlacements(v.offer.id);
  const first = placements[0];
  const o = v.offer;
  return {
    offer_id: o.id,
    catalog_id: v.catalog.id,
    status: v.status,
    price_cents: o.priceCents,
    price_kind: o.priceKind,
    price_unit: o.priceUnit,
    regular_price_cents: o.regularPriceCents,
    discount_percent: o.discountPercent,
    unit_price: unitPrice(o, v.product),
    derived_unit_price: derivedFor(v),
    conditions: { spar_plus_required: o.conditions.spPlusRequired, coupon_required: o.conditions.couponRequired, note: o.conditions.note },
    valid_from: v.window.from,
    valid_to: v.window.to,
    restriction: o.availability.restricted ? (o.availability.note ?? v.catalog.availability ?? "restricted") : null,
    source: { publication_id: v.catalog.id, page: first?.pdfPageNumber ?? null, printed_page_label: first?.printedPageLabel ?? null },
    ...retainedLabel(v),
  };
}

/** Catalog title + printed-validity label of an expired-retained offer (`validityLabel` of the central module). */
export function retainedLabel(v: OfferView): { catalog_title?: string; validity_label?: string } {
  if (v.status !== "expired" || !retentionOn() || !isRetained(v.catalog.id)) return {};
  // Any day after the printed end gives the expired-retained phase; the label itself depends only on the offer.
  const after = new Date(Date.parse(`${v.window.to}T12:00:00Z`) + 86_400_000);
  return { catalog_title: v.catalog.title, validity_label: validityLabel(v.offer, after) };
}

/**
 * Per-person share of a total: total_cents / count rounded half up to whole cents. Stated by the tool so the model
 * never divides (or rounds) a money amount itself.
 */
export type PerPerson = { cents: number; total_cents: number; count: number; rounding: "half_up_to_cent" };
export function perPerson(totalCents: number, count: number): PerPerson | null {
  if (!Number.isInteger(count) || count < 1 || !Number.isFinite(totalCents)) return null;
  return { cents: Math.floor((totalCents * 2 + count) / (2 * count)), total_cents: totalCents, count, rounding: "half_up_to_cent" };
}

/** Derived unit price of an offer view from the knowledge pack (exact packs only). */
export function derivedFor(v: OfferView): DerivedUnitPrice | null {
  const k = getKnowledge(v.product.id);
  return derivedUnitPrice(v.offer, v.product, k ? valueOf(k.pack) : null);
}

const PER: Record<PriceUnit, "pack" | "kg" | "100g" | "kos"> = { pack: "pack", kg: "kg", "100g": "100g", kos: "kos" };

export function offerFacts(v: OfferView, dto: OfferDto): LedgerFact[] {
  return offerFactsFor({ productId: v.product.id, offerId: v.offer.id, quantity: v.product.quantity }, dto);
}

/** The ledger facts of one offer row (also used by the adversarial harness, so it builds facts like the tools do). */
export function offerFactsFor(
  { productId, offerId, quantity }: { productId: string; offerId: string; quantity: OfferView["product"]["quantity"] },
  dto: OfferDto,
): LedgerFact[] {
  const facts: LedgerFact[] = [{ kind: "price", productId, offerId, cents: dto.price_cents, label: "price", per: PER[dto.price_unit] }];
  if (dto.regular_price_cents !== null) facts.push({ kind: "price", productId, offerId, cents: dto.regular_price_cents, label: "regular", per: PER[dto.price_unit] });
  if (dto.unit_price) facts.push({ kind: "price", productId, offerId, cents: dto.unit_price.cents, label: "unit", per: dto.unit_price.per });
  else if (dto.derived_unit_price) facts.push({ kind: "price", productId, offerId, cents: dto.derived_unit_price.cents, label: "unit", per: dto.derived_unit_price.per });
  if (dto.discount_percent !== null) facts.push({ kind: "percent", productId, offerId, value: dto.discount_percent });
  facts.push({ kind: "date", ref: offerId, iso: dto.valid_from, label: "valid_from" }, { kind: "date", ref: offerId, iso: dto.valid_to, label: "valid_to" });
  if (dto.source.page !== null) facts.push({ kind: "page", productId, catalogId: dto.catalog_id, pdfPageNumber: dto.source.page, printedPageLabel: dto.source.printed_page_label });
  if (quantity) facts.push({ kind: "quantity", productId, amount: quantity.amount, unit: quantity.unit });
  return facts;
}

/**
 * Best offer of a product on asOf: current first. Otherwise, in archive mode, its offer from the latest expired
 * catalogs (status "expired"); with includeExpired, its most recently ended expired offer. Upcoming never.
 */
export async function pickOffer(repo: CatalogRepository, productId: string, asOf: string, includeExpired: boolean): Promise<OfferView | null> {
  const views = await repo.getOffersForProduct(productId, asOf);
  const current = views.find((v) => v.status === "current");
  if (current) return current;
  const expired = views.filter((v) => v.status === "expired").sort(recentFirst);
  if (!expired.length) return null;
  // Archive mode, or (retention policy) any mode: the most recent offer of the usable expired catalogs, marked expired.
  const ids = new Set(await chatArchiveIds(repo, asOf));
  const archived = expired.find((v) => ids.has(v.catalog.id));
  if (archived) return archived;
  return includeExpired ? expired[0] : null;
}

/**
 * Archive marker shared by every catalog tool: `{ archived: true }` when the row's offer comes from an expired
 * catalog (offer.status "expired": archive mode, or an expired reference), else nothing. Spread it into the row.
 * An archived row's price was valid only in its window: never say it is valid now.
 */
export function archiveMark(v: { status: OfferView["status"] } | null | undefined): { archived?: true } {
  return v && v.status === "expired" ? { archived: true } : {};
}

/** Comparable price: unit price per kg/l when known, else pack price; null when neither is exact. */
export function comparablePrice(v: OfferView): { cents: number; per: "kg" | "l" | "pack" } | null {
  const u = unitPrice(v.offer, v.product);
  if (u) return { cents: u.cents, per: u.per };
  const pp = packPrice(v.offer, v.product);
  return pp ? { cents: pp.cents, per: "pack" } : null;
}

// ---------------------------------------------------------------- diet and exclusions

export const DIETS = ["vegetarian", "vegan", "lactose_free", "gluten_free", "organic"] as const;
export type Diet = (typeof DIETS)[number];

const NON_FOOD = new Set(["dom", "vrt", "gospodinjstvo", "higiena", "nega", "cistila", "kuhinja", "tekstil", "hisni-ljubljencki"]);
const MEAT = new Set(["meso", "perutnina", "mesni-izdelki", "ribe"]);
const DIET_TEXT: Record<Exclude<Diet, "vegetarian" | "organic">, RegExp> = {
  lactose_free: /\bbrez laktoze\b|\blactose free\b|\blaktoze prost/,
  gluten_free: /\bbrez glutena\b|\bgluten free\b/,
  vegan: /\bvegan|\btofu\b/,
};
export const DIET_BASIS: Record<Diet, string> = {
  vegetarian: "food product outside the meat, poultry, meat-product and fish categories",
  vegan: "printed marker 'vegan' or tofu",
  lactose_free: "printed marker 'brez laktoze'",
  gluten_free: "printed marker 'brez glutena'",
  organic: "printed standalone 'Bio' / 'Eko' marker in the product name or descriptor (food only)",
};
const KNOWLEDGE_DIET = { vegan: "vegan", lactose_free: "lactose_free", gluten_free: "gluten_free" } as const;
// "Bio" as its own printed word: "Bio-Oxymel" (a brand word) and "Biotherm" are not an organic claim.
const ORGANIC_MARK = /(?:^|[^\p{L}-])(?:bio|eko|ekolo[sš]k\p{L}*)(?![-\p{L}])/iu;

function productText(p: Product): string {
  return ` ${fold([p.name, p.brand ?? "", p.descriptor ?? "", ...p.aliases].join(" ")).replace(/[^a-z0-9%]+/g, " ")} `;
}

export function isFood(p: Product): boolean {
  return !NON_FOOD.has(p.categories[0] ?? "");
}

export function matchesDiet(p: Product, diet: Diet): boolean {
  if (!isFood(p)) return false;
  if (diet === "vegetarian") return !p.categories.some((c) => MEAT.has(c));
  const k = getKnowledge(p.id);
  if (diet === "organic") return !!k && hasDiet(k, "bio") && ORGANIC_MARK.test(`${p.name} ${p.descriptor ?? ""}`);
  // Knowledge diet flags come only from printed markers (name / descriptor / pack / catalog quote) — never inferred.
  return DIET_TEXT[diet].test(productText(p)) || (!!k && hasDiet(k, KNOWLEDGE_DIET[diet]));
}

/** True when any folded exclusion term occurs as a word prefix in the product's text. */
export function matchesExclusion(p: Product, terms: readonly string[]): string | null {
  const text = productText(p);
  for (const t of terms) {
    const f = fold(t).replace(/[^a-z0-9%]+/g, " ").trim();
    if (f && text.includes(` ${f}`)) return t;
  }
  return null;
}

// ---------------------------------------------------------------- legacy surface

/**
 * R6-02: the legacy pipeline's model-facing contract is the live release 41f5bd0's. The legacy engine marks the context
 * it hands its tools; a tool whose output grew after 41f5bd0 (search_products) then projects it back to the 41f5bd0
 * shape and rules. Unmarked contexts (core pipeline, tests, scripts) get the current shape.
 */
const LEGACY_SURFACE = Symbol.for("sparko.v2.legacySurface");
type LegacyMarked = ToolContext & { [LEGACY_SURFACE]?: true };

/** The same context, marked as the legacy pipeline's (41f5bd0 tool-output contract). */
export function legacySurfaceContext(ctx: ToolContext): ToolContext {
  return { ...ctx, [LEGACY_SURFACE]: true } as LegacyMarked;
}

/** True when the context is the legacy pipeline's (see legacySurfaceContext). */
export const isLegacySurface = (ctx: ToolContext): boolean => (ctx as LegacyMarked)[LEGACY_SURFACE] === true;

// ---------------------------------------------------------------- tool factory

export type ToolSpec<S extends z.ZodType, O> = {
  name: ToolName;
  description: string;
  coreDescription?: string;
  inputSchema: JsonSchema;
  zod: S;
  run: (input: z.output<S>, ctx: ToolContext, repo: CatalogRepository) => Promise<ToolResult<O>>;
};

/** Builds a ToolDefinition: zod parse → asOf check → run; unexpected errors become `unavailable`, never throws. */
export function defineTool<S extends z.ZodType, O>(spec: ToolSpec<S, O>, repo?: CatalogRepository): ToolDefinition {
  // Chat sees only the catalogs the retention policy makes user-facing (identity when the policy is off).
  const resolve = () => chatRepository(repo ?? getCatalogRepository());
  const parse = (raw: unknown): { ok: true; value: z.output<S> } | { ok: false; message: string } => {
    const r = spec.zod.safeParse(raw);
    if (r.success) return { ok: true, value: r.data };
    return { ok: false, message: r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") };
  };
  return {
    name: spec.name,
    description: spec.description,
    ...(spec.coreDescription !== undefined ? { coreDescription: spec.coreDescription } : {}),
    inputSchema: spec.inputSchema,
    parse,
    run: async (input: unknown, ctx: ToolContext) => {
      if (!isIsoDate(ctx.asOf)) return err(ctx, "invalid_input", `asOf must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(ctx.asOf)}`);
      // Every envelope (ok or error) carries the catalog mode of asOf; archive mode also carries the archive window.
      let mode: ReturnType<typeof modeFields> | null = null;
      try {
        mode = modeFields(await chatCatalogMode(resolve(), ctx.asOf));
      } catch {
        mode = null;
      }
      const withMode = <R extends ToolResult<unknown>>(r: R): R => (mode ? { ...r, ...mode } : r);
      const parsed = parse(input);
      if (!parsed.ok) return withMode(err(ctx, "invalid_input", parsed.message));
      try {
        return withMode(await spec.run(parsed.value, ctx, resolve()));
      } catch (e) {
        return withMode(err(ctx, "unavailable", `Catalog lookup failed: ${e instanceof Error ? e.message : String(e)}`));
      }
    },
  };
}
