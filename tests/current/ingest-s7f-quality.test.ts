/**
 * S7 final (Lead 2): `ingest validate` (quality report), `ingest review --html` (static review page) and the
 * one-command `ingest <pdf|folder>` CLI, all on a temp copy of the repository data. Nothing here reaches the network,
 * renders a real PDF or publishes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listVersions, readPointer } from "../../scripts/ingest/lib/dataset";
import { renameRetry } from "../../scripts/ingest/lib/fsutil";
import { runPipeline } from "../../scripts/ingest/lib/pipeline";
import { alternativesFor, qualityReport, writeReviewPage } from "../../scripts/ingest/lib/quality";
import { FIXTURE_RUN, makeRoot, removeRoot, REPO, TODAY, writeCatalogAssets } from "./helpers/ingestRoot";

const T = 300_000;
let root: string;
let runId: string;

beforeAll(() => {
  root = makeRoot("quality");
  writeCatalogAssets(root, "spar-5026", 3);
  runId = runPipeline(root, { source: FIXTURE_RUN, dryRun: true, today: TODAY }).runId;
}, T);
afterAll(() => removeRoot(root));

describe("ingest validate (quality report)", () => {
  it("summarises the run, routes nothing to datasets/ and writes quality.json + quality.md", () => {
    const before = { versions: listVersions(root), pointer: readPointer(root) };
    const q = qualityReport(root, runId);
    expect(q.schema).toBe("sparko.ingest.quality/1");
    // The fixture ships no product WebPs: validation must block the candidate, not wave it through.
    expect(q.verdict).toBe("blocked");
    expect(q.validation.passed).toBe(false);
    expect(q.gate.reasons.join(" ")).toMatch(/missing or not WebP/);
    expect(q.catalogId).toBe("spar-5026");
    expect(q.records).toMatchObject({ total: 7, autoAccepted: 2, review: 3, rejected: 1, nonPriced: 1 });
    expect(q.records.manualReviewSharePct).toBe(60);
    expect(q.gate.publishable).toBe(false);
    expect(q.failedSteps).toEqual([]);
    const dir = path.join(root, ".ingest", "runs", runId);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "quality.json"), "utf8")).runId).toBe(runId);
    const md = fs.readFileSync(path.join(dir, "quality.md"), "utf8");
    expect(md).toMatch(/Verdict: \*\*blocked\*\*/);
    expect(md).not.toMatch(/from cache ;/);
    expect({ versions: listVersions(root), pointer: readPointer(root) }).toEqual(before);
  }, T);

  it("an unknown run id is refused", () => {
    expect(() => qualityReport(root, "r-000000000000")).toThrow();
  }, T);
});

describe("ingest review --html", () => {
  it("writes a self-contained page: local assets only, no script source from the network, the apply command", () => {
    const r = writeReviewPage(root, runId);
    expect(r.items).toBe(3);
    expect(r.pages).toBe(2); // only pages that carry a record awaiting review
    const html = fs.readFileSync(r.file, "utf8");
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/(src|href)="https?:/i);
    expect(html).toContain(`ingest -- review ${runId} --apply`);
    const pagesDir = path.join(path.dirname(r.file), "review-assets", "pages");
    expect(fs.readdirSync(pagesDir).filter((f) => /^page-\d\d\.webp$/.test(f))).toHaveLength(2);
  }, T);
});

describe("review alternatives", () => {
  const prod = (id: string, name: string, brand: string | null, descriptor: string | null, packSize: string) =>
    ({ id, name, brand, descriptor, packSize }) as unknown as Parameters<typeof alternativesFor>[1][number];
  const products = [
    prod("kava-a", "Kava v zrnu", "Barcaffe", null, "1 kg"),
    prod("kava-b", "Kava v zrnu", "Barcaffe", null, "500 g"),
    prod("caj-c", "Čaj", "Teekanne", null, "20 g"),
  ];
  it("lists exact identity first, then probable (other pack) only; unrelated products never appear", () => {
    const alts = alternativesFor({ name: "Kava v zrnu", brand: "Barcaffe", packQuantity: 1, packUnit: "kg" }, products);
    expect(alts.map((a) => a.label)).toEqual(["exact match", "probable (other variant/pack)"]);
    expect(alts[0].detail).toMatch(/^kava-a /);
    expect(alts[1].detail).toMatch(/^kava-b /);
  });
  it("no name, no alternatives", () => {
    expect(alternativesFor({ line: 3, problem: "bad json" }, products)).toEqual([]);
  });
});

describe("renameRetry", () => {
  it("renames, and on a permanent error removes the temp file and rethrows", () => {
    const dir = fs.mkdtempSync(path.join(root, "rn-"));
    const a = path.join(dir, "a.tmp");
    fs.writeFileSync(a, "x");
    renameRetry(a, path.join(dir, "b"));
    expect(fs.readFileSync(path.join(dir, "b"), "utf8")).toBe("x");
    fs.writeFileSync(a, "y");
    expect(() => renameRetry(a, path.join(dir, "missing", "sub", "c"))).toThrow(/ENOENT/);
    expect(fs.existsSync(a)).toBe(false);
  });
});

describe("ingest CLI (one command)", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(REPO, "scripts", "ingest", "cli.ts"), ...args, "--root", root], {
      encoding: "utf8",
      env: { ...process.env, SPARKO_INGEST_TODAY: TODAY },
    });

  it("rejects a non-PDF and a duplicate edition before any run, writes the batch manifest under --root, exits 1", () => {
    const inbox = path.join(root, "inbox");
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, "261209-1-Katalog_9926.pdf"), "<!doctype html><title>403</title>");
    fs.writeFileSync(path.join(inbox, "261007-2-Katalog_INTERSPAR_1426.pdf"), Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1"));
    const r = cli("ingest", inbox, "--dry-run");
    expect(r.status, r.stderr).toBe(1);
    const out = JSON.parse(r.stdout);
    expect(out.manifest).toMatch(/^\.ingest\/batches\/b-[0-9a-f]{12}\.json$/);
    expect(fs.existsSync(path.join(root, out.manifest))).toBe(true);
    const by = Object.fromEntries(out.items.map((i: { file: string; status: string }) => [i.file, i.status]));
    expect(by["261209-1-Katalog_9926.pdf"]).toBe("rejected");
    expect(by["261007-2-Katalog_INTERSPAR_1426.pdf"]).toBe("duplicate");
    expect(out.items.every((i: { run: unknown }) => i.run === null)).toBe(true);
  }, T);

  it("validate on an unknown run exits non-zero", () => {
    const r = cli("validate", "r-000000000000");
    expect(r.status).not.toBe(0);
  }, T);
});
