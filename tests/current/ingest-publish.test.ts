/**
 * Ingest → review → audit → publish → rollback on a temp copy of the repository data (CONTRACTS §4; review findings
 * C4, H8, M4, M11):
 * - a version only enters datasets/ once validation passes (missing assets keep it in the run dir);
 * - publish refuses without a passing human audit, with pending review items (unless --allow-pending --by), with
 *   schema-invalid extractor lines, without --yes (plan only) and without --by;
 * - an audit with a wrong row fails for good; the correction is a new version that needs its own audit;
 * - every id of the sprint 6 release and the 763 saved live ids keep resolving after publish AND after rollback;
 * - publish/rollback are crash-safe: an injected failure at every step is detected by `health` and healed by
 *   `repair` or by repeating the command; the history is only appended to;
 * - rollback needs --by and --yes, and refuses a target whose build validation failed;
 * - the audit CSV neutralises spreadsheet formulas; the audit sampler is deterministic and page-stratified.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAudit, auditStatus, csvCell, exportAudit, parseCsv, readAuditLog, releaseAuditStatus, selectSample } from "../../scripts/ingest/lib/audit";
import { drift, listVersions, parseTexts, readManifest, readPointer, readSrcTexts, readVersionTexts } from "../../scripts/ingest/lib/dataset";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { applyReview, exportReviewCsv, runPipeline } from "../../scripts/ingest/lib/pipeline";
import { health, publish, readHistory, repair, rollback } from "../../scripts/ingest/lib/release";
import { FIXTURE_RUN, makeRoot, publishedIds, removeRoot, resolverOf, SAVED_LIVE_IDS, TODAY, writeCatalogAssets, writeProductAssets } from "./helpers/ingestRoot";

const T = 300_000;
let root: string;
let base: string;
let versions0: string[]; // the versions committed with the repository (the sprint 6 base, plus any image-only snapshot)
let hist0: number; // history lines committed with the repository
const SPRINT6 = "20261207-f4075a9704df";
let baseIds: string[];
let snapshot: Record<string, Buffer>;
let runId: string;
let v0: string; // the version built before review (2 auto-accepted offers; never published)
let v1: string; // the version after review (audit fails on it)
let v2: string; // the corrected version (audit passes, published)
let newIds: string[];

const readSrcBytes = () => Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "src", "data", f))]));
const write = (name: string, text: string) => {
  const f = path.join(root, "sheets", name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

/** Fills the decision column of an exported audit sheet: `ok` everywhere except the rows `edit` changes. */
function decide(csv: string, edit: (offerId: string, row: Record<string, string>) => void = () => {}): string {
  const rows = parseCsv(csv);
  const header = rows.shift()!;
  const out = [header.join(",")];
  for (const r of rows) {
    const row = Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]));
    row.decision = "ok";
    edit(row.offerId, row);
    out.push(header.map((h) => csvCell(row[h])).join(","));
  }
  return out.join("\r\n") + "\r\n";
}

/** Runs the fixture (or resumes), writes packshots for any new product id it creates, and re-runs once if needed. */
function runReady(start: Partial<Parameters<typeof runPipeline>[1]> = {}): ReturnType<typeof runPipeline> {
  const go = () => runPipeline(root, { source: FIXTURE_RUN, today: TODAY, ...start });
  const r = go();
  if (asmOf(r)?.inDatasets) return r;
  writeProductAssets(root, (r.state.steps.identity.output?.newProductIds as string[]) ?? []);
  return go();
}

const gateOf =(r: ReturnType<typeof runPipeline>) => r.state.steps.publish_gate.output as { publishable: boolean; reasons: string[]; command: string | null };
const asmOf = (r: ReturnType<typeof runPipeline>) => r.state.steps.assemble.output as { inDatasets: boolean; version: string; validationPassed: boolean };

beforeAll(() => {
  root = makeRoot("publish");
  base = readPointer(root)!.current;
  versions0 = listVersions(root);
  hist0 = readHistory(root).length;
  baseIds = publishedIds(parseTexts(readSrcTexts(root)));
  snapshot = readSrcBytes();
  writeCatalogAssets(root, "spar-5026", 3);
}, T);
afterAll(() => removeRoot(root));

describe("ingest → review → audit → publish → rollback", () => {
  it("the sprint 6 base publishes 1,669 products and 763 live ones, and is grandfathered for the audit", () => {
    const d = parseTexts(readSrcTexts(root));
    expect(d.catalog.products.length + d.historical.products.length).toBe(1669);
    expect(SAVED_LIVE_IDS).toHaveLength(763);
    expect(new Set(SAVED_LIVE_IDS)).toEqual(new Set(d.catalog.products.map((p) => p.id)));
    // the published base is the grandfathered sprint 6 version, or an image-only snapshot of it (S7 D7)
    if (base === SPRINT6) expect(auditStatus(root, base)).toEqual({ state: "legacy", marker: "legacy-import" });
    else {
      // a chain of image-only snapshots (S7 D7, S8): the current version is publishable as image-only over its own base,
      // every earlier link is still an audited image-only release (though no longer publishable over the current
      // version), and the chain ends at sprint 6
      const chain: string[] = [];
      let v = base;
      while (v !== SPRINT6) {
        expect(chain).not.toContain(v);
        chain.push(v);
        const st = v === base ? auditStatus(root, v) : releaseAuditStatus(root, v);
        if (v !== base) expect(auditStatus(root, v)).toMatchObject({ state: "stale" });
        expect(st).toMatchObject({ state: "image_only", entry: { version: v } });
        if (st.state !== "image_only") break;
        expect(st.baseState).toBe(st.entry.base === SPRINT6 ? "legacy" : "image_only");
        v = st.entry.base;
      }
      expect(v).toBe(SPRINT6);
      expect(chain.length).toBeGreaterThan(0);
    }
    expect(releaseAuditStatus(root, SPRINT6)).toEqual({ state: "legacy", marker: "legacy-import" });
    expect(health(root)).toMatchObject({ current: base, ok: true });
  });

  it("a version with missing packshots fails validation and stays out of datasets/", () => {
    const before = listVersions(root);
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    runId = r.runId;
    expect(r.state.status).toBe("done");
    expect((r.state.steps.validate.output as { failed: string[] }).failed.join("\n")).toMatch(/^assets:/m);
    expect(asmOf(r).inDatasets).toBe(false);
    expect(listVersions(root)).toEqual(before);
    expect(gateOf(r).reasons.some((x) => x.startsWith("validation failed"))).toBe(true);
    newIds = r.state.steps.identity.output!.newProductIds as string[];
    expect(newIds).toHaveLength(2);
  }, T);

  it("with packshots the version enters datasets/, but the gate is closed while a review item is pending", () => {
    writeProductAssets(root, newIds);
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
    expect(r.runId).toBe(runId);
    expect(asmOf(r)).toMatchObject({ validationPassed: true, inDatasets: true });
    v0 = v1 = asmOf(r).version;
    expect(listVersions(root)).toContain(v1);
    const gate = gateOf(r);
    expect(gate.publishable).toBe(false);
    expect(gate.command).toBeNull();
    expect(gate.reasons.join("\n")).toMatch(/await review/);
    expect(readPointer(root)!.current).toBe(base);
  }, T);

  it("publish refuses without an audit and with pending review; --allow-pending --by lifts only the review refusal", () => {
    const plan = publish(root, v1, { yes: true, by: "test" });
    expect(plan.done).toBe(false);
    const why = plan.refused.join("\n");
    expect(why).toMatch(/no human audit/);
    expect(why).toMatch(/review item\(s\) of run .* are pending/);
    expect(plan.pendingReview).toBe(3);
    const allowed = publish(root, v1, { yes: true, by: "test", allowPending: true });
    expect(allowed.refused.join("\n")).not.toMatch(/are pending/);
    expect(allowed.refused.join("\n")).toMatch(/no human audit/);
    expect(publish(root, v1, { allowPending: true }).refused.join("\n")).toMatch(/are pending/); // --allow-pending needs --by
    expect(readPointer(root)!.current).toBe(base);
    expect(readSrcBytes()).toEqual(snapshot);
    expect(readHistory(root)).toHaveLength(hist0);
  }, T);

  it("the review sheet decides the pending items and the re-run has nothing pending", () => {
    const rows = parseCsv(exportReviewCsv(root, runId));
    const header = rows.shift()!;
    expect(rows).toHaveLength(3);
    const ix = (n: string) => header.indexOf(n);
    const enc = (r: string[]) => r.map((c) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",");
    const sheet = (rs: string[][]) => [header, ...rs].map(enc).join("\r\n") + "\r\n";
    for (const r of rows) {
      r[ix("decision")] = "accept";
      // the reviewer's price for the disagreement
      if (r[ix("reason")] === "price_disagreement") [r[ix("field")], r[ix("value")]] = ["priceCents", "219"];
    }
    // the instruction-looking text and the unplaceable offer cannot be accepted: refused, not silently kept pending
    let applied = applyReview(root, runId, write("review.csv", sheet(rows)), "test");
    expect(applied.problems).toHaveLength(2);
    expect(applied.problems.join("\n")).toMatch(/can only be rejected/);
    expect(applied.problems.join("\n")).toMatch(/cannot be placed/);
    expect(applied.applied).toBe(2); // the accepted price row: its price + its decision
    const priceRow = rows.find((r) => r[ix("reason")] === "price_disagreement")!;
    const rest = rows.filter((r) => r !== priceRow).map((r) => r.map((c, i) => (i === ix("decision") ? "reject" : c)));
    // a second row for the accepted offer: the reviewer's (formula-looking) name, which the audit sheet must neutralise
    const nameRow = priceRow.map((c, i) => (i === ix("decision") ? "" : i === ix("field") ? "name" : i === ix("value") ? "=1+1 Sir edamec" : c));
    applied = applyReview(root, runId, write("review-2.csv", sheet([...rest, nameRow])), "test");
    expect(applied.problems).toEqual([]);
    expect(applied.applied).toBe(3);
    const r = runReady();
    expect(r.runId).toBe(runId);
    expect((r.state.steps.review.output as { pending: number }).pending).toBe(0);
    expect(asmOf(r).inDatasets).toBe(true);
    newIds = r.state.steps.identity.output!.newProductIds as string[];
    expect(newIds.length).toBeGreaterThan(2);
    expect(gateOf(r).publishable).toBe(true);
    v1 = asmOf(r).version;
    expect(v1).not.toBe(v0);
    expect(gateOf(r).command).toBe(`ingest publish ${v1} --yes --by <name>`);
    expect(publish(root, v1, { by: "test" }).pendingReview).toBe(0);
  }, T);

  it("the audit sheet neutralises formulas, and a wrong row fails the audit for good with an overrides file", () => {
    const exp = exportAudit(root, v1);
    expect(exp.entry.populationSize).toBeGreaterThan(0);
    expect(exp.entry.sampleSize).toBe(exp.entry.populationSize); // A-03: the default audit is the whole population
    expect(exp.entry.n).toBe(exp.entry.populationSize);
    expect(exp.csv).toMatch(/(^|,)"?'=1\+1 Sir edamec/m);
    expect(exp.csv).not.toMatch(/(^|,)"?[=+\-@]/m);

    let target: { offerId: string; price: number } | null = null;
    const d = readVersion(v1);
    const sheet = decide(exp.csv, (id, row) => {
      if (target) return;
      const o = d.catalog.offers.find((x) => x.id === id);
      if (!o || o.catalogId !== "spar-5026" || o.priceCents == null || o.priceCents < 50) return;
      target = { offerId: id, price: o.priceCents - 10 };
      row.decision = "wrong";
      row.field = "priceCents";
      row.value = String(target.price);
      row.note = "price on the page differs";
    });
    expect(target).not.toBeNull();
    const res = applyAudit(root, v1, write("audit-v1.csv", sheet), "auditor");
    expect(res.problems).toEqual([]);
    expect(res.passed).toBe(false);
    expect(res.entry).toMatchObject({ wrong: 1, rejected: 0, passed: false, by: "auditor" });
    expect(res.corrections).toMatch(/audit-corrections-[0-9a-f]{12}\.jsonl$/);
    const fix = fs.readFileSync(path.join(root, res.corrections!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(fix).toEqual([expect.objectContaining({ field: "priceCents", value: target!.price, by: "auditor" })]);
    expect(auditStatus(root, v1).state).toBe("failed");

    // a later all-ok sheet for the same version does not un-fail it: the wrong value is in its immutable files
    exportAudit(root, v1);
    expect(applyAudit(root, v1, write("audit-v1-ok.csv", decide(exp.csv)), "someone else").passed).toBe(true);
    expect(auditStatus(root, v1).state).toBe("failed");
    const plan = publish(root, v1, { yes: true, by: "test" });
    expect(plan.done).toBe(false);
    expect(plan.refused.join("\n")).toMatch(/audit by auditor failed \(1 wrong, 0 rejected\)/);
    expect(readPointer(root)!.current).toBe(base);

    // the log is append-only and the version is untouched
    expect(readAuditLog(root, v1).map((e) => e.type)).toEqual(["export", "signoff", "export", "signoff"]);
    expect(listVersions(root)).toContain(v1);
    expect(readManifest(root, v1).audit).toEqual({ log: `audit/${v1}/log.jsonl` });

    // the correction: the run resumed with the overrides file builds a NEW version
    const r = runReady({ resume: runId, overrides: [path.join(root, res.corrections!)] });
    expect(r.state.status).toBe("done");
    expect(gateOf(r).reasons).toEqual([]);
    v2 = asmOf(r).version;
    expect(v2).not.toBe(v1);
    expect(readVersion(v2).catalog.offers.find((o) => o.id === target!.offerId)!.priceCents).toBe(target!.price);
    expect(auditStatus(root, v2).state).toBe("missing");
  }, T);

  it("publish without --by or --yes moves nothing; after a passing audit publish --yes --by goes live", () => {
    const exp = exportAudit(root, v2, { at: "2026-12-07T10:00:00.000Z" });
    const res = applyAudit(root, v2, write("audit-v2.csv", decide(exp.csv)), "auditor", "2026-12-07T10:05:00.000Z");
    expect(res.problems).toEqual([]);
    expect(res.passed).toBe(true);
    expect(res.entry).toMatchObject({ ok: exp.entry.sampleSize, wrong: 0, sampleSize: exp.entry.sampleSize, populationSize: exp.entry.populationSize, seed: exp.entry.seed });
    expect(res.entry!.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(auditStatus(root, v2).state).toBe("passed");

    const plan = publish(root, v2, {});
    expect(plan.refused).toEqual([]);
    expect(plan.done).toBe(false);
    expect(plan.diff!.lostIds).toEqual([]);
    expect(plan.diff!.catalogs.added).toEqual(["spar-5026"]);
    expect(plan.offers!.added).toBeGreaterThan(0);
    expect(plan.offers!.head.length).toBeLessThanOrEqual(20);
    expect(fs.readFileSync(path.join(root, plan.offers!.file), "utf8")).toMatch(/^# offers .* -> /);
    expect(publish(root, v2, { yes: true }).refused.join()).toMatch(/--by <name> is required/);
    expect(readPointer(root)!.current).toBe(base);
    expect(readSrcBytes()).toEqual(snapshot);

    const done = publish(root, v2, { yes: true, by: "test" });
    expect(done.refused).toEqual([]);
    expect(done.done).toBe(true);
    expect(readPointer(root)).toMatchObject({ current: v2, previous: base, publishedBy: "test" });
    expect(drift(root)).toEqual([]);
    expect(readHistory(root).slice(hist0)).toEqual([
      expect.objectContaining({ action: "publish", from: base, to: v2, by: "test", audit: expect.objectContaining({ state: "passed", by: "auditor", fileSha256: res.entry!.fileSha256 }) }),
    ]);
    expect(health(root).ok).toBe(true);

    const r = resolverOf(parseTexts(readSrcTexts(root)));
    expect(r.resolveSavedIds(baseIds).unknown).toEqual([]);
    const saved = r.resolveSavedIds(SAVED_LIVE_IDS);
    expect(saved.unknown).toEqual([]);
    expect(saved.resolved).toHaveLength(763);
    expect(r.resolveSavedIds(newIds).unknown).toEqual([]);

    // re-publishing the current version with nothing drifted is a no-op
    const again = publish(root, v2, { yes: true, by: "test" });
    expect(again).toMatchObject({ resync: true, done: false, refused: [] });
    expect(readHistory(root)).toHaveLength(hist0 + 1);
  }, T);

  it("the same extraction is not ingested twice", () => {
    const r = runPipeline(root, { source: FIXTURE_RUN, today: TODAY, homeOrder: 1 });
    expect(r.runId).not.toBe(runId);
    expect(r.state.status).toBe("duplicate");
    expect(listVersions(root).sort()).toEqual([...new Set([...versions0, v0, v1, v2])].sort());
  }, T);

  it("rollback needs --by, prints a plan without --yes, and with both restores src/data byte-for-byte", () => {
    expect(rollback(root, {}).refused.join()).toMatch(/--by <name> is required/);
    expect(rollback(root, { yes: true }).done).toBe(false);
    const plan = rollback(root, { by: "test", reason: "test reason" });
    expect(plan).toMatchObject({ from: v2, to: base, refused: [], done: false });
    expect(plan.diff!.lostIds.length).toBeGreaterThan(0); // reported, never silently dropped
    expect(readPointer(root)!.current).toBe(v2);

    const res = rollback(root, { by: "test", reason: "test reason", yes: true });
    expect(res).toMatchObject({ from: v2, to: base, done: true });
    expect(readPointer(root)).toMatchObject({ current: base, previous: v2 });
    expect(readSrcBytes()).toEqual(snapshot);
    expect(listVersions(root).sort()).toEqual([...new Set([...versions0, v0, v1, v2])].sort());
    const r = resolverOf(parseTexts(readSrcTexts(root)));
    const saved = r.resolveSavedIds([...SAVED_LIVE_IDS, ...newIds]);
    expect(saved.resolved).toHaveLength(763);
    expect([...saved.unknown].sort()).toEqual([...newIds].sort());
    expect(readHistory(root).slice(hist0).map((h) => h.action)).toEqual(["publish", "rollback"]);
  }, T);

  it("rollback --to refuses a version whose build validation failed", () => {
    const fake = "20261201-0000000000aa";
    fs.cpSync(path.join(root, "datasets", base), path.join(root, "datasets", fake), { recursive: true });
    const mf = path.join(root, "datasets", fake, "manifest.json");
    const m = JSON.parse(fs.readFileSync(mf, "utf8"));
    m.version = fake;
    m.validation = { passed: false, checks: [{ name: "assets", pass: false, detail: "1: missing" }] };
    fs.writeFileSync(mf, JSON.stringify(m, null, 2));
    const plan = rollback(root, { to: fake, by: "test", reason: "test reason", yes: true });
    expect(plan.done).toBe(false);
    expect(plan.refused.join()).toMatch(/failed its build validation/);
    expect(readPointer(root)!.current).toBe(base);
    expect(publish(root, fake, { yes: true, by: "test" }).refused.join()).toMatch(/build validation failed/);
    fs.rmSync(path.join(root, "datasets", fake), { recursive: true });
  }, T);

  it("crash recovery: a failure at every step of publish/rollback is detected and healed; history is only appended", () => {
    const hist = () => readHistory(root);
    const n0 = hist().length;

    // staged but nothing swapped: src/data and pointer untouched, no leftover staging dir
    expect(() => publish(root, v2, { yes: true, by: "test", failAt: "after-stage" })).toThrow(/after-stage/);
    expect(readPointer(root)!.current).toBe(base);
    expect(health(root)).toMatchObject({ ok: true, staging: [] });

    // one file swapped, pointer still old: status reports drift; repair restores src/data to the pointer's version
    expect(() => publish(root, v2, { yes: true, by: "test", failAt: "mid-swap" })).toThrow(/mid-swap/);
    expect(readPointer(root)!.current).toBe(base);
    expect(health(root).srcDataDrift.length).toBeGreaterThan(0);
    expect(health(root).ok).toBe(false);
    const rep = repair(root, { by: "test", yes: true });
    expect(rep.resynced.length).toBeGreaterThan(0);
    expect(rep.after.ok).toBe(true);
    expect(readSrcBytes()).toEqual(snapshot);
    expect(hist().length).toBe(n0 + 1);

    // all files swapped, pointer not written: a repeated publish finishes the job
    expect(() => publish(root, v2, { yes: true, by: "test", failAt: "before-pointer" })).toThrow(/before-pointer/);
    expect(readPointer(root)!.current).toBe(base);
    expect(health(root).srcDataDrift.length).toBeGreaterThan(0);
    expect(publish(root, v2, { yes: true, by: "test" }).done).toBe(true);
    expect(health(root).ok).toBe(true);
    expect(readPointer(root)).toMatchObject({ current: v2, previous: base });

    // pointer written, history line missing: health flags it, repair appends it (never rewrites)
    const before = fs.readFileSync(path.join(root, "datasets", "history.jsonl"), "utf8");
    expect(() => rollback(root, { by: "test", reason: "test reason", yes: true, failAt: "before-history" })).toThrow(/before-history/);
    expect(readPointer(root)!.current).toBe(base);
    expect(health(root)).toMatchObject({ historyMatchesPointer: false, ok: false, srcDataDrift: [] });
    const rep2 = repair(root, { by: "test", yes: true });
    expect(rep2.after.ok).toBe(true);
    const after = fs.readFileSync(path.join(root, "datasets", "history.jsonl"), "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(hist().at(-1)).toMatchObject({ action: "repair", to: base });

    // rollback interrupted mid-swap: repeating the rollback command heals it as well
    publish(root, v2, { yes: true, by: "test" });
    expect(() => rollback(root, { by: "test", reason: "test reason", yes: true, failAt: "mid-swap" })).toThrow(/mid-swap/);
    expect(readPointer(root)!.current).toBe(v2);
    expect(health(root).srcDataDrift.length).toBeGreaterThan(0);
    const re = publish(root, v2, { yes: true, by: "test" }); // publish <current> re-syncs
    expect(re).toMatchObject({ resync: true, done: true });
    expect(health(root).ok).toBe(true);
    expect(rollback(root, { by: "test", reason: "test reason", yes: true }).done).toBe(true);
    expect(readSrcBytes()).toEqual(snapshot);
    expect(repair(root, { by: "test", yes: true }).resynced).toEqual([]);
    expect(repair(root, { yes: true }).refused.join()).toMatch(/--by/);
  }, T);
});

describe("schema-invalid extractor lines block publish (M11)", () => {
  let r2: string;
  afterAll(() => removeRoot(r2));
  it("a garbage records.jsonl line keeps the gate closed and publish refuses even with --allow-pending", () => {
    r2 = makeRoot("invalid");
    const src = path.join(r2, "fixture-run");
    fs.cpSync(FIXTURE_RUN, src, { recursive: true });
    fs.appendFileSync(path.join(src, "records.jsonl"), '{"schema":"sparko.extract.record/1","kind":"priced_offer","fields":42}\n');
    writeCatalogAssets(r2, "spar-5026", 3);
    const first = runPipeline(r2, { source: src, today: TODAY });
    writeProductAssets(r2, first.state.steps.identity.output!.newProductIds as string[]);
    const r = runPipeline(r2, { source: src, today: TODAY });
    expect(gateOf(r).reasons.join("\n")).toMatch(/schema-invalid/);
    const version = asmOf(r).version;
    expect(asmOf(r).inDatasets).toBe(true);
    const exp = exportAudit(r2, version);
    const f = path.join(r2, "audit.csv");
    fs.writeFileSync(f, decide(exp.csv));
    expect(applyAudit(r2, version, f, "auditor").passed).toBe(true);
    const plan = publish(r2, version, { yes: true, by: "test", allowPending: true });
    expect(plan.done).toBe(false);
    expect(plan.invalidRecords).toBe(1);
    expect(plan.refused.join("\n")).toMatch(/schema-invalid/);
    expect(plan.refused.join("\n")).not.toMatch(/audit/);
  }, T);
});

describe("audit CSV and sampler", () => {
  it("csvCell neutralises formula prefixes and quotes separators", () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-2")).toBe("'-2");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tx")).toBe("'\tx");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell("Jogurt")).toBe("Jogurt");
    expect(parseCsv(`a,b\r\n${csvCell('x,"y"')},2\r\n`)).toEqual([["a", "b"], ['x,"y"', "2"]]);
  });

  const rows = Array.from({ length: 240 }, (_, i) => ({
    offerId: `o-${String(i).padStart(3, "0")}`,
    catalogId: i < 120 ? "spar-a" : "spar-b",
    page: (i % 24) + 1,
    flags: i % 37 === 5 ? ["price_from_ocr"] : [],
  }));
  const ids = (xs: { offerId: string }[]) => xs.map((x) => x.offerId);

  it("≤ n offers are all audited", () => {
    expect(ids(selectSample(rows.slice(0, 60), 60, "0123abcd"))).toEqual(ids(rows.slice(0, 60)));
  });

  it("the sample is deterministic per seed, at least n, contains every flagged offer, and covers every stratum", () => {
    const a = selectSample(rows, 60, "0123abcd");
    const b = selectSample(rows, 60, "0123abcd");
    const c = selectSample(rows, 60, "fedc9876");
    expect(ids(a)).toEqual(ids(b));
    expect(ids(a)).not.toEqual(ids(c));
    expect(a.length).toBeGreaterThanOrEqual(60);
    const flagged = rows.filter((r) => r.flags.length);
    expect(flagged.length).toBeGreaterThan(0);
    for (const f of flagged) expect(ids(a)).toContain(f.offerId);
    // 48 strata (2 catalogs × 24 pages) and n = 60: round-robin covers every stratum, none gets more than 2 draws
    const strata = new Map<string, number>();
    for (const r of a.filter((x) => !x.flags.length)) strata.set(`${r.catalogId}:${r.page}`, (strata.get(`${r.catalogId}:${r.page}`) ?? 0) + 1);
    const all = new Set(rows.map((r) => `${r.catalogId}:${r.page}`));
    expect(new Set(a.map((r) => `${r.catalogId}:${r.page}`))).toEqual(all);
    expect(Math.max(...strata.values())).toBeLessThanOrEqual(2);
  });
});

function readVersion(v: string) {
  return parseTexts(readVersionTexts(root, v));
}
