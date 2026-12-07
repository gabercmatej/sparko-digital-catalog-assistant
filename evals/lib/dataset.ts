/**
 * The benchmark cases were generated from the V3.1 dataset (tests/fixtures/datasets/v3.1). Every eval script runs with
 * `npx tsx --tsconfig evals/tsconfig.json …`, which maps `@/data/*` to that snapshot; this guard refuses a run that
 * resolved the live src/data instead (after the sprint 6 data lands its catalog ids differ and every case breaks).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { catalogs } from "@/lib/catalog";

const SNAPSHOT = fileURLToPath(new URL("../../tests/fixtures/datasets/v3.1/catalog.json", import.meta.url));

/** Catalog ids of the V3.1 snapshot vs the ones the app modules loaded; null when they match. */
export function datasetMismatch(): string | null {
  const want = (JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { catalogs: { id: string }[] }).catalogs.map((c) => c.id).sort().join(",");
  const got = catalogs.map((c) => c.id).sort().join(",");
  return want === got ? null : `loaded catalogs [${got}] are not the V3.1 snapshot [${want}]`;
}

/** Exit (code 2) unless the run is pinned to the V3.1 snapshot. */
export function assertPinnedDataset(): void {
  const why = datasetMismatch();
  if (!why) return;
  console.error(`[evals] ${why}. Run with: npx tsx --tsconfig evals/tsconfig.json <script>`);
  process.exit(2);
}
