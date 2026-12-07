/** Directory layout of the ingestion CLI (CONTRACTS §4). `root` is the repository root (tests pass a temp copy). */
import fs from "node:fs";
import path from "node:path";

/** Files of one dataset version: the exact `src/data` file names (see docs/data/ADR-001-dataset-storage.md). */
export const DATA_FILES = [
  "catalog.json",
  "historical.json",
  "product-knowledge.json",
  "catalog-sources.json",
  "historical-sources.json",
  "future-promos.json",
  "id-aliases.json",
] as const;
export type DataFile = (typeof DATA_FILES)[number];

export const datasetsDir = (root: string) => path.join(root, "datasets");
export const versionDir = (root: string, version: string) => path.join(datasetsDir(root), version);
export const pointerPath = (root: string) => path.join(datasetsDir(root), "current.json");
export const srcDataDir = (root: string) => path.join(root, "src", "data");
export const publicDir = (root: string) => path.join(root, "public");

/** Run state is local and never committed: `.ingest/` ignores itself (no edit of the root .gitignore needed). */
export function ingestDir(root: string): string {
  const dir = path.join(root, ".ingest");
  if (!fs.existsSync(path.join(dir, ".gitignore"))) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
  }
  return dir;
}
export const runsDir = (root: string) => path.join(ingestDir(root), "runs");
export const runDir = (root: string, runId: string) => path.join(runsDir(root), runId);

export const VERSION_RE = /^\d{8}-[0-9a-f]{12}$/;
export const RUN_ID_RE = /^r-[0-9a-f]{12}$/;
