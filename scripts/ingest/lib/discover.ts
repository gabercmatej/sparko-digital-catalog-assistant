/**
 * S7 final (Lead 2): catalog discovery without network access.
 *
 *  - `LocalFolderAdapter` lists the PDFs in an inbox folder (default `<root>/.ingest/inbox`).
 *  - `uploadPdf` is the manual upload path: integrity-checks a hand-downloaded PDF and copies it into the inbox
 *    under a sanitised name (never overwrites, refuses the same bytes twice).
 *  - `discover` is the scheduler-compatible entry point: READ-ONLY triage (planBatch) of what an adapter offers.
 *    It never extracts, never writes datasets/, never publishes. Exit contract for a scheduler: 0 = nothing new,
 *    3 = new edition(s) waiting for an operator (`ingest <inbox> --dry-run`), 1 = error / rejected file.
 *
 * spar.si is not an adapter: the 2026-12-08 single check of https://www.spar.si/letak returned 403 with a Cloudflare
 * challenge, so only operator-downloaded PDFs (or a future source SPAR authorises in writing) enter the pipeline.
 */
import fs from "node:fs";
import path from "node:path";
import { AdapterNotConfigured, AuthorizedSourceAdapter, FeedAdapter, type SourceAdapter, type SourceItem } from "./adapters";
import { checkPdf, MAX_PDF_BYTES, planBatch, type BatchItem } from "./batch";
import { sha256File } from "./fsutil";

export const inboxDir = (root: string) => path.join(root, ".ingest", "inbox");

/** Every PDF directly inside one folder (not recursive, no symlinks followed out of it), sorted by name. */
export class LocalFolderAdapter implements SourceAdapter {
  readonly name = "local-folder";
  constructor(readonly dir: string) {}
  discover(): SourceItem[] {
    const d = path.resolve(this.dir);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return [];
    return fs
      .readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.pdf$/i.test(e.name))
      .map((e) => e.name)
      .sort()
      .map((n) => ({ kind: "pdf" as const, file: path.join(d, n) }));
  }
}

export function discoveryAdapter(name: string, root: string, inbox?: string): SourceAdapter {
  if (name === "local" || name === "local-folder") return new LocalFolderAdapter(inbox ?? inboxDir(root));
  if (name === "feed") return new FeedAdapter();
  if (name === "authorized-source") return new AuthorizedSourceAdapter();
  throw new AdapterNotConfigured(`unknown adapter ${name} (local | feed | authorized-source)`);
}

/** Keeps letters, digits, dot, dash and underscore; one ".pdf" suffix; no path parts. */
export function safePdfName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").normalize("NFKD").replace(/[^\x20-\x7e]/g, "");
  const stem = base.replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 120);
  if (!stem) throw new Error(`unusable file name ${JSON.stringify(name)}`);
  return `${stem}.pdf`;
}

export type UploadResult = { status: "added" | "duplicate"; file: string; sha256: string; bytes: number };

/** Manual upload: integrity check (magic bytes, EOF marker, size cap), then a copy into the inbox. */
export function uploadPdf(root: string, src: string, opts: { inbox?: string; name?: string } = {}): UploadResult {
  const abs = path.resolve(src);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`not a file: ${src}`);
  const chk = checkPdf(abs);
  if (!chk.ok) throw new Error(`rejected ${path.basename(abs)}: ${chk.problems.join("; ")} (limit ${MAX_PDF_BYTES} bytes)`);
  const inbox = path.resolve(opts.inbox ?? inboxDir(root));
  fs.mkdirSync(inbox, { recursive: true });
  const sha = sha256File(abs);
  for (const it of new LocalFolderAdapter(inbox).discover())
    if (it.kind === "pdf" && sha256File(it.file) === sha) return { status: "duplicate", file: it.file, sha256: sha, bytes: chk.bytes };
  const dest = path.join(inbox, safePdfName(opts.name ?? path.basename(abs)));
  if (path.dirname(dest) !== inbox) throw new Error("upload target escapes the inbox");
  fs.copyFileSync(abs, dest, fs.constants.COPYFILE_EXCL); // never overwrites
  return { status: "added", file: dest, sha256: sha, bytes: chk.bytes };
}

export type DiscoverResult = {
  adapter: string;
  source: string | null;
  checkedAt: string;
  items: { file: string; status: BatchItem["status"]; catalogId: string | null; reason: string | null }[];
  newCount: number;
  next: string[];
  exitCode: 0 | 1 | 3;
};

/** Read-only triage of what the adapter offers. Writes nothing. */
export function discover(root: string, opts: { adapter?: string; inbox?: string; now?: Date } = {}): DiscoverResult {
  const adapter = discoveryAdapter(opts.adapter ?? "local", root, opts.inbox);
  const found = adapter.discover();
  const dir = adapter instanceof LocalFolderAdapter ? path.resolve(adapter.dir) : null;
  const base = { adapter: adapter.name, source: dir, checkedAt: (opts.now ?? new Date()).toISOString() };
  if (!found.length || !dir) return { ...base, items: [], newCount: 0, next: [], exitCode: 0 };
  const items = planBatch(root, dir).map((it) => ({ file: path.basename(it.file), status: it.status, catalogId: it.edition?.catalogId ?? null, reason: it.reason }));
  const newCount = items.filter((i) => i.status === "new").length;
  const rejected = items.some((i) => i.status === "rejected");
  return {
    ...base,
    items,
    newCount,
    next: newCount ? [`npm run ingest -- ingest "${dir}" --dry-run`] : [],
    exitCode: rejected ? 1 : newCount ? 3 : 0,
  };
}
