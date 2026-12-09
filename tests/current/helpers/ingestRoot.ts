/**
 * A throw-away repository root for ingest tests: a copy of src/data and datasets/ (every committed version, the
 * pointer, history and audit trail) in the OS temp dir; makeSprint6Root narrows it to the sprint 6 release state. Nothing here touches the real worktree's data, pointer or public/ assets.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writePointer } from "../../../scripts/ingest/lib/dataset";
import { webpHeader } from "../../../scripts/ingest/lib/fsutil";
import { syncSrcData } from "../../../scripts/ingest/lib/release";
import type { Loaded } from "../../../scripts/ingest/lib/types";
import { createIdResolver } from "@/lib/catalog/resolve";

export const REPO = path.resolve(__dirname, "..", "..", "..");
export const FIXTURE_RUN = path.join(REPO, "tests", "fixtures", "ingest", "extract-run-basic");
export const SAVED_LIVE_IDS: string[] = JSON.parse(fs.readFileSync(path.join(REPO, "tests", "fixtures", "ingest", "saved-live-ids.json"), "utf8")).ids;
export const TODAY = "2026-12-07";

export function makeRoot(label: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sparko-ingest-${label}-`));
  fs.cpSync(path.join(REPO, "src", "data"), path.join(root, "src", "data"), { recursive: true });
  fs.cpSync(path.join(REPO, "datasets"), path.join(root, "datasets"), { recursive: true });
  return root;
}

/** The grandfathered sprint 6 release (LEGACY_VERSIONS) and the pointer it was published with. */
export const SPRINT6 = "20261207-f4075a9704df";
const SPRINT6_POINTER = { current: SPRINT6, previous: null, publishedAt: "2026-12-07T12:33:03.013Z", publishedBy: "ingest-cli" };

/**
 * A throw-away root in the sprint 6 release state, whatever the repository has published since: only the sprint 6
 * version, its original pointer, no history or audit trail, and src/data equal to that version. For tests whose
 * subject is the grandfathered legacy release or an empty history.
 */
export function makeSprint6Root(label: string): string {
  const root = makeRoot(label);
  const ds = path.join(root, "datasets");
  for (const e of fs.readdirSync(ds)) {
    if (/^\d{8}-[0-9a-f]{12}$/.test(e) && e !== SPRINT6) fs.rmSync(path.join(ds, e), { recursive: true, force: true });
  }
  fs.rmSync(path.join(ds, "audit"), { recursive: true, force: true });
  fs.rmSync(path.join(ds, "history.jsonl"), { force: true });
  writePointer(root, SPRINT6_POINTER);
  syncSrcData(root, SPRINT6);
  return root;
}

export function removeRoot(root: string): void {
  if (!root.startsWith(os.tmpdir())) return;
  // Windows under load: a just-exited child or a scanner can hold a handle (EBUSY/EPERM). Retry, then leave the
  // temp dir behind rather than fail a test on cleanup.
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.warn(`removeRoot: left ${root} (${(e as NodeJS.ErrnoException).code ?? e})`);
  }
}

const put = (root: string, rel: string, data: Buffer) => {
  const f = path.join(root, "public", ...rel.split("/").filter(Boolean));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
};

/** The page renders and PDF a manual catalog import needs (packshots are added separately). */
export function writeCatalogAssets(root: string, catalogId: string, pages: number): void {
  put(root, `/catalog/${catalogId}/katalog.pdf`, Buffer.from("%PDF-1.4\n% test fixture\n"));
  put(root, `/catalog/${catalogId}/cover.webp`, webpHeader(720, 977));
  for (let i = 1; i <= pages; i++) {
    const nn = String(i).padStart(2, "0");
    put(root, `/catalog/${catalogId}/pages/page-${nn}.webp`, webpHeader(720, 977));
    put(root, `/catalog/${catalogId}/thumbs/page-${nn}.webp`, webpHeader(720, 977));
  }
}

export function writeProductAssets(root: string, productIds: string[]): void {
  for (const id of productIds) put(root, `/products/${id}.webp`, webpHeader(400, 400));
}

/** Resolver over live + historical products/offers + aliases of a loaded dataset (what the app resolves saved ids with). */
export function resolverOf(d: Loaded) {
  return createIdResolver({
    productIds: [...d.catalog.products, ...d.historical.products].map((p) => p.id),
    offers: [...d.catalog.offers, ...d.historical.offers],
    aliases: d.aliases.aliases,
  });
}

/** Every product and offer id a dataset publishes (live + historical) plus its aliases. */
export function publishedIds(d: Loaded): string[] {
  return [
    ...[...d.catalog.products, ...d.historical.products].map((p) => p.id),
    ...[...d.catalog.offers, ...d.historical.offers].map((o) => o.id),
    ...Object.keys(d.aliases.aliases),
  ];
}
