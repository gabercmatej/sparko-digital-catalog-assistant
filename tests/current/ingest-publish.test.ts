/**
 * Ingest → publish → rollback on a temp copy of the repository data (CONTRACTS §4, compatibility rules):
 * - a version only enters datasets/ once validation passes (missing assets keep it in the run dir);
 * - publish without --yes is a plan; with --yes it moves the pointer and regenerates src/data;
 * - every id of the sprint 6 release (1,669 products + offers) and the saved-items list of all 763 live ids
 *   keep resolving after publish AND after rollback, with 0 dropped;
 * - rollback restores src/data byte-for-byte and deletes nothing; ids that only the rolled-back version had are
 *   reported as unknown, never silently dropped;
 * - the same extraction is not ingested twice.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drift, listVersions, parseTexts, publish, readPointer, readSrcTexts, rollback } from "../../scripts/ingest/lib/dataset";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { runPipeline } from "../../scripts/ingest/lib/pipeline";
import { FIXTURE_RUN, makeRoot, publishedIds, removeRoot, resolverOf, SAVED_LIVE_IDS, TODAY, writeCatalogAssets, writeProductAssets } from "./helpers/ingestRoot";

const T = 180_000;
let root: string;
let base: string;
let baseIds: string[];
let snapshot: Record<string, Buffer>;
let version: string;
let newIds: string[];
let runId: string;

const readSrcBytes = () => Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "src", "data", f))]));

beforeAll(() => {
  root = makeRoot("publish");
  base = readPointer(root)!.current;
  const d = parseTexts(readSrcTexts(root));
  baseIds = publishedIds(d);
  snapshot = readSrcBytes();
  writeCatalogAssets(root, "spar-5026", 3);
}, T);
afterAll(() => removeRoot(root));

describe("ingest → publish → rollback", () => {
  it("the sprint 6 base publishes 1,669 products and 763 live ones, and the saved-items fixture matches it", () => {
    const d = parseTexts(readSrcTexts(root));
    expect(d.catalog.products.length + d.historical.products.length).toBe(1669);
    expect(SAVED_LIVE_IDS).toHaveLength(763);
    expect(new Set(SAVED_LIVE_IDS)).toEqual(new Set(d.catalog.products.map((p) => p.id)));
  });

  it("a version with missing packshots fails validation and stays out of datasets/", () => {
    const before = listVersions(root);
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    runId = r.runId;
    expect(r.state.status).toBe("done");
    const v = r.state.steps.validate.output as { passed: boolean; failed: string[] };
    expect(v.passed).toBe(false);
    expect(v.failed.join("\n")).toMatch(/^assets:/m);
    const asm = r.state.steps.assemble.output as { inDatasets: boolean; version: string };
    expect(asm.inDatasets).toBe(false);
    expect(listVersions(root)).toEqual(before);
    const gate = r.state.steps.publish_gate.output as { publishable: boolean; reasons: string[] };
    expect(gate.publishable).toBe(false);
    expect(gate.reasons.some((x) => x.startsWith("validation failed"))).toBe(true);
    newIds = r.state.steps.identity.output!.newProductIds as string[];
    expect(newIds).toHaveLength(2);
  }, T);

  it("adding the packshots and re-running re-validates and writes the version to datasets/", () => {
    writeProductAssets(root, newIds);
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    expect(r.runId).toBe(runId);
    expect(r.executed).toEqual(expect.arrayContaining(["validate", "assemble", "publish_gate"]));
    expect(r.executed).not.toContain("identity");
    const asm = r.state.steps.assemble.output as { inDatasets: boolean; version: string; validationPassed: boolean };
    expect(asm.validationPassed).toBe(true);
    expect(asm.inDatasets).toBe(true);
    version = asm.version;
    expect(listVersions(root)).toContain(version);
    const gate = r.state.steps.publish_gate.output as { publishable: boolean; command: string; published: boolean };
    expect(gate.publishable).toBe(true);
    expect(gate.command).toBe(`ingest publish ${version} --yes`);
    expect(gate.published).toBe(false);
    expect(readPointer(root)!.current).toBe(base);
    // unchanged inputs: only the report is re-written
    expect(runPipeline(root, { source: FIXTURE_RUN, today: TODAY }).executed).toEqual(["report"]);
  }, T);

  it("publish without --yes is a plan and moves nothing", () => {
    const plan = publish(root, version, { by: "test" });
    expect(plan.refused).toEqual([]);
    expect(plan.done).toBe(false);
    expect(plan.diff!.lostIds).toEqual([]);
    expect(plan.diff!.catalogs.added).toEqual(["spar-5026"]);
    expect(readPointer(root)!.current).toBe(base);
    expect(readSrcBytes()).toEqual(snapshot);
  }, T);

  it("publish --yes moves the pointer, regenerates src/data, and every published + saved id still resolves", () => {
    const plan = publish(root, version, { yes: true, by: "test" });
    expect(plan.done).toBe(true);
    const p = readPointer(root)!;
    expect(p).toMatchObject({ current: version, previous: base, publishedBy: "test" });
    expect(drift(root)).toEqual([]);
    const d = parseTexts(readSrcTexts(root));
    expect(d.catalog.catalogs.map((c) => c.id)).toContain("spar-5026");
    const r = resolverOf(d);
    const all = r.resolveSavedIds(baseIds);
    expect(all.unknown).toEqual([]);
    expect(all.resolved).toHaveLength(new Set(baseIds).size);
    const saved = r.resolveSavedIds(SAVED_LIVE_IDS);
    expect(saved.unknown).toEqual([]);
    expect(saved.resolved).toHaveLength(763);
    expect(r.resolveSavedIds(newIds).unknown).toEqual([]);
    expect(publish(root, version, { by: "test" }).refused.join()).toMatch(/already current/);
  }, T);

  it("the same extraction is not ingested twice", () => {
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY, homeOrder: 1 });
    expect(r.runId).not.toBe(runId);
    expect(r.state.status).toBe("duplicate");
    expect(r.state.steps.identity.status).toBe("skipped");
    expect(listVersions(root)).toHaveLength(2);
  }, T);

  it("rollback restores src/data byte-for-byte, deletes nothing, and reports (not drops) ids it no longer has", () => {
    const res = rollback(root, { by: "test" });
    expect(res).toEqual({ from: version, to: base });
    expect(readPointer(root)).toMatchObject({ current: base, previous: version });
    expect(readSrcBytes()).toEqual(snapshot);
    expect(drift(root)).toEqual([]);
    expect(listVersions(root).sort()).toEqual([base, version].sort());
    expect(fs.existsSync(path.join(root, "datasets", version, "manifest.json"))).toBe(true);
    const r = resolverOf(parseTexts(readSrcTexts(root)));
    const saved = r.resolveSavedIds([...SAVED_LIVE_IDS, ...newIds]);
    expect(saved.resolved).toHaveLength(763);
    expect(saved.unknown).toEqual(newIds);
    expect(r.resolveSavedIds(baseIds).unknown).toEqual([]);
  }, T);

  it("rollback forward to the newer version works the same way (pointer only)", () => {
    expect(rollback(root, { to: version, by: "test" })).toEqual({ from: base, to: version });
    expect(drift(root)).toEqual([]);
    expect(rollback(root, { by: "test" })).toEqual({ from: version, to: base });
    expect(readSrcBytes()).toEqual(snapshot);
  }, T);
});
