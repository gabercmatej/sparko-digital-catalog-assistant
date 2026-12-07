import { z } from "zod";
import type { LedgerFact, ToolContext } from "@/lib/assistant/v2/contracts";
import type { CatalogRepository, OfferView } from "@/lib/catalog/repository";
import type { NormalizedBox } from "@/lib/types";
import { defineTool, err, ok } from "./common";
import { s } from "./schema";

const zod = z.strictObject({
  product_id: z.string().trim().min(1).max(200),
  offer_id: z.string().trim().max(200).nullish().transform((v) => (v ? v : null)),
});

const inputSchema = s.object({
  product_id: s.string("Catalog product id."),
  offer_id: s.string("A specific offer of that product. '' = the offer valid today (else the most recent one)."),
});

export type CatalogLocationData = {
  product_id: string;
  offer_id: string;
  status: "current" | "upcoming" | "expired";
  catalog: { catalog_id: string; title: string; banner: string; valid_from: string; valid_to: string; pdf_url: string; page_count: number; historical: boolean };
  placements: { pdf_page_number: number; printed_page_label: string | null; bbox: NormalizedBox }[];
};

async function run(input: z.output<typeof zod>, ctx: ToolContext, repo: CatalogRepository) {
  const product = await repo.getProduct(input.product_id);
  if (!product) return err(ctx, "not_found", `Unknown product_id "${input.product_id}".`);
  const views = await repo.getOffersForProduct(product.id, ctx.asOf);
  let view: OfferView | undefined;
  if (input.offer_id !== null) {
    view = views.find((v) => v.offer.id === input.offer_id);
    if (!view) {
      const offer = await repo.getOffer(input.offer_id);
      return offer
        ? err(ctx, "invalid_input", `Offer "${input.offer_id}" belongs to another product.`, { offer_ids: views.map((v) => v.offer.id) })
        : err(ctx, "not_found", `Unknown offer_id "${input.offer_id}".`, { offer_ids: views.map((v) => v.offer.id) });
    }
  } else {
    view = views.find((v) => v.status === "current") ?? [...views].sort((a, b) => (a.window.to < b.window.to ? 1 : -1))[0];
  }
  if (!view) return err(ctx, "unavailable", `"${product.name}" has no catalog offer.`);
  const placements = await repo.getPlacements(view.offer.id);
  if (placements.length === 0) return err(ctx, "unavailable", `No page location is recorded for offer "${view.offer.id}".`);
  const pub = await repo.getPublication(view.catalog.id);
  const historical = pub?.historical ?? view.historical;

  const facts: LedgerFact[] = placements.map((p) => ({ kind: "page", productId: product.id, catalogId: view.catalog.id, pdfPageNumber: p.pdfPageNumber, printedPageLabel: p.printedPageLabel }));
  facts.push({ kind: "date", ref: view.offer.id, iso: view.window.from, label: "valid_from" }, { kind: "date", ref: view.offer.id, iso: view.window.to, label: "valid_to" });
  const data: CatalogLocationData = {
    product_id: product.id,
    offer_id: view.offer.id,
    status: view.status,
    catalog: {
      catalog_id: view.catalog.id,
      title: view.catalog.title,
      banner: view.catalog.retailer,
      valid_from: view.catalog.validFrom,
      valid_to: view.catalog.validTo,
      // The PDF of a historical catalog is no longer served (only saved ids still resolve): never hand out a dead link.
      pdf_url: historical ? "" : view.catalog.pdfUrl,
      page_count: view.catalog.pageCount,
      historical,
    },
    placements: placements.map((p) => ({ pdf_page_number: p.pdfPageNumber, printed_page_label: p.printedPageLabel, bbox: p.bbox })),
  };
  return ok(ctx, [view.catalog.id], data, facts, [product.id], [view.offer.id]);
}

export const catalogLocationSpec = {
  name: "get_catalog_location" as const,
  description:
    "Where a product's offer is printed: catalog (title, banner, validity, PDF url), PDF page number(s), printed page label and box. offer_id null = today's offer, else the most recent. Status says whether the offer is current, upcoming or expired. not_found / invalid_input for wrong ids; unavailable when no page is recorded.",
  inputSchema,
  zod,
  run,
};

export const createCatalogLocation = (repo?: CatalogRepository) => defineTool(catalogLocationSpec, repo);
