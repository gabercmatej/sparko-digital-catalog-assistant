import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository, OfferView } from "@/lib/catalog/repository";
import { packPrice, productContent, unitPrice } from "@/lib/pricing";
import { archiveMark, defineTool, derivedFor, err, offerDto, offerFacts, ok, pickOffer, productDto, upcomingHint, type OfferDto, type ProductDto } from "./common";
import { attributeFacts, differences, type AttributeFacts, type Difference } from "./differences";
import { s } from "./schema";

const zod = z.strictObject({
  product_ids: z
    .array(z.string().trim().min(1).max(200))
    .min(2)
    .max(6)
    .refine((ids) => new Set(ids).size === ids.length, "product_ids must be unique"),
});

const inputSchema = s.object({
  product_ids: s.array(s.string("Catalog product id."), "2-6 distinct product ids from previous tool results."),
});

type Row = ProductDto & {
  offer: OfferDto | null;
  pack_price_cents: number | null;
  /**
   * Price per kg / l (printed or computed from the pack content), else the derived price per piece when the printed
   * pack count is known (10/1 rolls, 6 eggs): count = pieces in the pack. The same number as search's
   * offer.unit_price / offer.derived_unit_price. Null when unknown: never divide the pack price yourself.
   */
  unit_price: RowUnitPrice | null;
  unavailable_reason: string | null;
  /** Known attributes (kind, brand, pack size, fat %, printed variants / diet). */
  facts: AttributeFacts;
  /** Differences vs the first product of product_ids (empty for the first). */
  differences_vs_first: Difference[];
  /** Typed differences vs the cheapest products (null on the cheapest itself / when not comparable). */
  vs_cheapest: VsCheapest | null;
  /** Archive mode: the offer is from the latest expired catalogs (a past price; never say it is valid now). */
  archived?: true;
};

/**
 * All amounts are this product minus the reference product (positive = dearer / bigger). Null when this product is the
 * reference or the two are not comparable (different unit dimension, unknown pack content).
 */
export type VsCheapest = {
  /** vs cheapest_by_pack: pack (or piece) price difference in cents. */
  pack_price_difference_cents: number | null;
  /** vs cheapest_by_unit: price per kg / l difference in cents (unit_per says which). */
  unit_price_difference_cents: number | null;
  unit_per: "kg" | "l" | null;
  /** vs cheapest_by_piece: price per piece difference in cents. */
  piece_price_difference_cents: number | null;
  /** vs cheapest_by_unit (else cheapest_by_pack): pack content difference, same dimension only. */
  pack_size_difference: { amount: number; unit: "g" | "ml"; vs_product_id: string } | null;
};
export type RowUnitPrice = { cents: number; per: "kg" | "l" | "kos"; basis: "printed" | "computed" | "derived"; count?: number };
type PiecePick = { product_id: string; offer_id: string; cents: number; per: "kos"; count: number } | null;
type Pick = { product_id: string; offer_id: string; cents: number; per: "kg" | "l" | "pack" } | null;

export type CompareData = {
  products: Row[];
  /** Lowest price per kg / l among products with the same unit dimension as the majority; null when < 2 comparable. */
  cheapest_by_unit: Pick;
  cheapest_by_pack: Pick;
  /** Lowest derived price per piece (pack price / printed piece count) among >= 2 piece-priced products, else null. */
  cheapest_by_piece: PiecePick;
  /** Products not comparable by unit price (piece goods, other dimension, weight unknown). */
  not_unit_comparable: string[];
};

/** Printed / computed price per kg / l, else the derived one (per piece when the pack count is printed). Same as search. */
function rowUnit(v: OfferView): RowUnitPrice | null {
  const u = unitPrice(v.offer, v.product);
  if (u) return u;
  const d = derivedFor(v);
  return d ? { cents: d.cents, per: d.per, basis: "derived", count: d.count } : null;
}

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const products = [];
  for (const id of input.product_ids) {
    const p = await repo.getProduct(id);
    if (!p) return err(ctx, "not_found", `Unknown product_id "${id}".`);
    products.push(p);
  }
  const rows: Row[] = [];
  const views: OfferView[] = [];
  const facts: LedgerFact[] = [];
  const first = attributeFacts(products[0]);
  for (const [i, p] of products.entries()) {
    const af = attributeFacts(p);
    const diff = i === 0 ? [] : differences(first, af);
    const v = await pickOffer(repo, p.id, ctx.asOf, false);
    if (!v) {
      rows.push({ ...productDto(p), offer: null, pack_price_cents: null, unit_price: null, unavailable_reason: `no offer valid on ${ctx.asOf}`, facts: af, differences_vs_first: diff, vs_cheapest: null });
      continue;
    }
    const dto = await offerDto(repo, v);
    facts.push(...offerFacts(v, dto));
    views.push(v);
    rows.push({ ...productDto(p), offer: dto, pack_price_cents: packPrice(v.offer, v.product)?.cents ?? null, unit_price: rowUnit(v), unavailable_reason: null, facts: af, differences_vs_first: diff, vs_cheapest: null, ...archiveMark(v) });
  }
  if (views.length < 2) {
    return err(ctx, "unavailable", `Fewer than two of the products have an offer valid on ${ctx.asOf}.`, {
      ...(await upcomingHint(repo, ctx.asOf)),
      priced_product_ids: views.map((v) => v.product.id),
    });
  }

  const units = views.map((v) => ({ v, u: unitPrice(v.offer, v.product) })).filter((x) => x.u !== null);
  const kg = units.filter((x) => x.u!.per === "kg");
  const l = units.filter((x) => x.u!.per === "l");
  const group = kg.length >= l.length ? kg : l;
  let cheapestUnit: Pick = null;
  if (group.length >= 2) {
    const best = [...group].sort((a, b) => a.u!.cents - b.u!.cents)[0];
    cheapestUnit = { product_id: best.v.product.id, offer_id: best.v.offer.id, cents: best.u!.cents, per: best.u!.per };
    for (const x of group) {
      if (x === best) continue;
      facts.push({ kind: "total", ref: `unit_difference:${x.v.product.id}`, cents: x.u!.cents - best.u!.cents, label: "difference" });
    }
  }
  const packs = views.map((v) => ({ v, pp: packPrice(v.offer, v.product) })).filter((x) => x.pp !== null);
  let cheapestPack: Pick = null;
  if (packs.length >= 2) {
    const best = [...packs].sort((a, b) => a.pp!.cents - b.pp!.cents)[0];
    cheapestPack = { product_id: best.v.product.id, offer_id: best.v.offer.id, cents: best.pp!.cents, per: "pack" };
    for (const x of packs) {
      if (x === best) continue;
      facts.push({ kind: "total", ref: `pack_difference:${x.v.product.id}`, cents: x.pp!.cents - best.pp!.cents, label: "difference" });
    }
  }
  // Per piece: products whose only unit price is the derived price per piece (printed pack count known).
  const pieces = views.map((v) => ({ v, u: rowUnit(v) })).filter((x) => x.u !== null && x.u.per === "kos");
  let cheapestPiece: PiecePick = null;
  if (pieces.length >= 2) {
    const best = [...pieces].sort((a, b) => a.u!.cents - b.u!.cents)[0];
    cheapestPiece = { product_id: best.v.product.id, offer_id: best.v.offer.id, cents: best.u!.cents, per: "kos", count: best.u!.count ?? 1 };
    for (const x of pieces) {
      if (x === best) continue;
      facts.push({ kind: "total", ref: `piece_difference:${x.v.product.id}`, cents: x.u!.cents - best.u!.cents, label: "difference" });
    }
  }
  const pieceDiff = new Map(cheapestPiece ? pieces.map((x) => [x.v.product.id, x.u!.cents - cheapestPiece!.cents] as const) : []);
  // Typed differences per row (the same numbers as the difference facts above, plus pack content).
  const unitDiff = new Map(group.length >= 2 && cheapestUnit ? group.map((x) => [x.v.product.id, x.u!.cents - cheapestUnit!.cents] as const) : []);
  const packDiff = new Map(cheapestPack ? packs.map((x) => [x.v.product.id, x.pp!.cents - cheapestPack!.cents] as const) : []);
  const refId = cheapestUnit?.product_id ?? cheapestPack?.product_id ?? null;
  const refContent = refId ? productContent(products.find((p) => p.id === refId)!) : null;
  for (const row of rows) {
    if (!row.offer) continue;
    const p = products.find((x) => x.id === row.product_id)!;
    const c = productContent(p);
    const size =
      refId && refId !== p.id && c && refContent && c.dim === refContent.dim
        ? { amount: c.amount - refContent.amount, unit: (c.dim === "mass" ? "g" : "ml") as "g" | "ml", vs_product_id: refId }
        : null;
    const ud = cheapestUnit && p.id !== cheapestUnit.product_id ? (unitDiff.get(p.id) ?? null) : null;
    const pd = cheapestPack && p.id !== cheapestPack.product_id ? (packDiff.get(p.id) ?? null) : null;
    const kd = cheapestPiece && p.id !== cheapestPiece.product_id ? (pieceDiff.get(p.id) ?? null) : null;
    if (ud === null && pd === null && kd === null && size === null) continue;
    row.vs_cheapest = { pack_price_difference_cents: pd, unit_price_difference_cents: ud, unit_per: ud === null ? null : cheapestUnit!.per as "kg" | "l", piece_price_difference_cents: kd, pack_size_difference: size };
    if (size && size.amount !== 0) facts.push({ kind: "quantity", productId: p.id, amount: Math.abs(size.amount), unit: size.unit });
  }
  const inGroup = new Set([...(group.length >= 2 ? group : []), ...(pieces.length >= 2 ? pieces : [])].map((x) => x.v.product.id));
  const data: CompareData = {
    products: rows,
    cheapest_by_unit: cheapestUnit,
    cheapest_by_pack: cheapestPack,
    cheapest_by_piece: cheapestPiece,
    not_unit_comparable: views.filter((v) => !inGroup.has(v.product.id)).map((v) => v.product.id),
  };
  return ok(
    ctx,
    views.map((v) => v.catalog.id),
    data,
    facts,
    products.map((p) => p.id),
    views.map((v) => v.offer.id),
  );
}

export const compareProductsSpec = {
  name: "compare_products" as const,
  description:
    "Compare 2-6 products by their current offers: pack price and price per kg / l (only products of the same unit dimension are unit-compared). Returns cheapest_by_unit, cheapest_by_pack, cheapest_by_piece (price per piece from the printed pack count, e.g. toilet paper 10/1) and difference facts; each priced row has unit_price {cents, per kg|l|kos, basis, count} and vs_cheapest {pack_price_difference_cents, unit_price_difference_cents, unit_per, piece_price_difference_cents, pack_size_difference} (this minus cheapest; null = not comparable): quote these, never subtract yourself; each product carries facts (kind, brand, pack size, fat %, printed variants / diet) and differences_vs_first. not_found for unknown ids; unavailable when fewer than two have a valid offer. Rows with archived: true marks a past price from the latest (expired) catalog: say so, never present it as valid now.",
  inputSchema,
  zod,
  run,
};

export const createCompareProducts = (repo?: CatalogRepository) => defineTool(compareProductsSpec, repo);
