/** Shapes shared by the ingestion modules (CONTRACTS §4). */
import { z } from "zod";
import type { KnowledgeFile } from "../../../src/lib/catalog/knowledge";
import type { CatalogData, FuturePromoData, HistoricalData } from "../../../src/lib/types";
import { VERSION_RE } from "./paths";

export type SourceOffer = {
  sourceQuote?: string | null;
  validityEvidence?: string | null;
  verificationMethod?: string | null;
  verificationNotes?: string | null;
};
export type SourcesFile = {
  products: Record<string, { imageProvenance?: string | null }>;
  offers: Record<string, SourceOffer>;
  excluded: Record<string, { page: number; text?: string; reason?: string }[]>;
  pages: Record<string, Record<string, { theme: string | null; offersOnPage: number | null; notes: string | null }>>;
};
export type AliasFile = { schema: string; note: string; aliases: Record<string, string> };

/** One dataset version, parsed. */
export type Loaded = {
  catalog: CatalogData;
  historical: HistoricalData;
  knowledge: KnowledgeFile;
  sources: SourcesFile;
  historicalSources: SourcesFile;
  futurePromos: FuturePromoData;
  aliases: AliasFile;
};

export type Check = { name: string; pass: boolean; detail: string };

export const manifestSchema = z.object({
  schema: z.literal("sparko.dataset.manifest/1"),
  datasetVersion: z.string().regex(/^\d{8}-[0-9a-f]{12}$/),
  createdAt: z.string(),
  files: z.record(z.string(), z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.number().int().nonnegative() })),
  catalogs: z.array(
    z.object({
      id: z.string(),
      validFrom: z.string(),
      validTo: z.string(),
      role: z.enum(["live", "historical"]),
      sourcePdfSha256: z.string().nullable(),
      latestValidTo: z.string(),
    }),
  ),
  retention: z.object({ enabled: z.boolean(), retainedCatalogIds: z.array(z.string()) }),
  counts: z.object({ products: z.number().int(), offers: z.number().int(), placements: z.number().int(), knowledgeCoverage: z.number().min(0).max(1) }),
  idAliases: z.record(z.string(), z.string()),
  builtFrom: z.object({
    gitSha: z.string(),
    extractRuns: z.array(z.object({ pdfSha256: z.string(), pipelineVersion: z.string(), recordsSha256: z.string() })),
    overridesSha256: z.string().nullable(),
  }),
  /** The append-only human audit log of this version (relative to datasets/). The version content never changes. */
  audit: z.object({ log: z.string() }).optional(),
  validation: z.object({ passed: z.boolean(), checks: z.array(z.object({ name: z.string(), pass: z.boolean(), detail: z.string() })) }),
});
export type DatasetManifest = z.infer<typeof manifestSchema>;

/** R6-05: the pointer names version directories; anything but a version id (e.g. "../../x") is rejected. */
const versionId = z.string().regex(VERSION_RE, "not a dataset version id (YYYYMMDD-<12 hex>)");
export const pointerSchema = z.object({
  current: versionId,
  previous: versionId.nullable(),
  publishedAt: z.string(),
  publishedBy: z.string(),
});
export type DatasetPointer = z.infer<typeof pointerSchema>;
