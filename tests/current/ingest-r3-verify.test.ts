/**
 * R3 verification of the ingest pipeline's safety properties (sprint 7). Everything runs on temp copies of the
 * repository data in the sprint 6 release state (makeSprint6Root); nothing here touches src/data, datasets/ or public/ of the worktree.
 * Properties already proved elsewhere are cited, not repeated:
 * - P1 crash at every publish/rollback step: ingest-publish.test.ts > "crash recovery: a failure at every step ..."
 * - P6 schema-invalid lines: ingest-pipeline.test.ts > "schema-invalid lines become invalid_record review items ...",
 *   ingest-publish.test.ts > "a garbage records.jsonl line keeps the gate closed and publish refuses even with --allow-pending"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeVersion, drift, fileHashes, listVersions, parseTexts, readManifest, readPointer, readSrcTexts, readVersionTexts } from "../../scripts/ingest/lib/dataset";
import { applyAudit, csvCell, exportAudit } from "../../scripts/ingest/lib/audit";
import { acquireLock, LockError, lockPath } from "../../scripts/ingest/lib/lock";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { applyReview, exportReviewCsv, parseCsv, readRunState, runPipeline } from "../../scripts/ingest/lib/pipeline";
import { health, type HistoryEntry, publish, readHistory, repair, rollback } from "../../scripts/ingest/lib/release";
import { syncSrcData } from "../../scripts/ingest/lib/release";
import { writePointer } from "../../scripts/ingest/lib/dataset";
import { FIXTURE_RUN, makeRoot, makeSprint6Root, removeRoot, TODAY, writeCatalogAssets, writeProductAssets } from "./helpers/ingestRoot";

const T = 300_000;
const roots: string[] = [];
const fresh = (label: string) => {
  const r = makeSprint6Root(label);
  roots.push(r);
  return r;
};
/** S8: a build carries every live product forward, and every product of a new version needs complete image-quality
 *  metadata; the sprint 6 release has none, so builds start from the repository's current (S7 image) release. */
const freshCurrent = (label: string) => {
  const r = makeRoot(label);
  roots.push(r);
  return r;
};
afterAll(() => roots.forEach(removeRoot));

type RunOut = ReturnType<typeof runPipeline>;
const asm = (r: RunOut) => r.state.steps.assemble.output as { inDatasets: boolean; version: string; dir: string };

/** Runs the fixture end to end (writing packshots for the new products), so that its version lands in datasets/. */
function runToDatasets(root: string): RunOut {
  writeCatalogAssets(root, "spar-5026", 3);
  const go = () => runPipeline(root, { source: FIXTURE_RUN, today: TODAY });
  const r = go();
  if (asm(r).inDatasets) return r;
  writeProductAssets(root, (r.state.steps.identity.output?.newProductIds as string[]) ?? []);
  return go();
}

const versionBytes = (root: string, v: string) => Object.fromEntries([...DATA_FILES, "manifest.json"].map((f) => [f, fs.readFileSync(path.join(root, "datasets", v, f), "utf8")]));
const srcBytes = (root: string) => Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "src", "data", f))]));

/** A new immutable version built from the current one (valid manifest hashes), e.g. to stand in for "an already published release". */
function forgeVersion(root: string, mutate: (t: ReturnType<typeof readVersionTexts>) => ReturnType<typeof readVersionTexts>, day = "2026-12-08"): string {
  const base = readPointer(root)!.current;
  const texts = mutate({ ...readVersionTexts(root, base) });
  const version = computeVersion(texts, day);
  const dir = path.join(root, "datasets", version);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of DATA_FILES) fs.writeFileSync(path.join(dir, f), texts[f]);
  const m = JSON.parse(JSON.stringify(readManifest(root, base)));
  m.version = version;
  m.files = fileHashes(texts);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  return version;
}
/** Human audit sign-off of `version` (every sampled offer `ok`) against the current pointer: since R6-03 only an audited
 *  release may be the pointer target that repair / rollback / publish re-run copy into src/data. */
function signOff(root: string, version: string): void {
  const rows = parseCsv(exportAudit(root, version).csv);
  const header = rows.shift()!;
  const out = [header.join(",")];
  for (const r of rows) {
    const row = Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""]));
    row.decision = "ok";
    out.push(header.map((h) => csvCell(row[h])).join(","));
  }
  const f = path.join(root, `audit-${version}.csv`);
  fs.writeFileSync(f, out.join("\r\n") + "\r\n");
  if (!applyAudit(root, version, f, "auditor").passed) throw new Error(`setup: audit of ${version} did not pass`);
}
const touch = (t: ReturnType<typeof readVersionTexts>) => ({ ...t, "future-promos.json": t["future-promos.json"] + "\n", "id-aliases.json": t["id-aliases.json"] + "\n" });
/** S8: a forged release that is NOT the grandfathered sprint 6 one must carry complete image metadata (image_metadata)
 *  before any rollback may target it; this copy marks every legacy image (no state) needs_review, i.e. shows none. */
const touchS8 = (t: ReturnType<typeof readVersionTexts>) => {
  const cat = JSON.parse(t["catalog.json"]);
  for (const p of cat.products) if (!p.image.quality) p.image.quality = "needs_review";
  return touch({ ...t, "catalog.json": JSON.stringify(cat, null, 2) + "\n" });
};

// ------------------------------------------------------------------ P1 atomic, crash-safe publish (H8)
describe("P1 crash safety (additional to ingest-publish > crash recovery)", () => {
  let root: string;
  let base: string;
  let v: string;
  beforeAll(() => {
    root = fresh("r3-crash");
    base = readPointer(root)!.current;
    v = forgeVersion(root, touch);
    signOff(root, v);
    // the forged version stands in as the already-published current one; base is its predecessor
    syncSrcData(root, v);
    writePointer(root, { current: v, previous: base, publishedAt: "2026-12-08T00:00:00.000Z", publishedBy: "setup" });
  });

  it("at every injected failure the pointer names a fully verifiable version, version dirs are untouched and no lock or staging dir is left", () => {
    const vDirs = () => Object.fromEntries(listVersions(root).map((x) => [x, versionBytes(root, x)]));
    const before = vDirs();
    for (const failAt of ["after-stage", "mid-swap", "before-pointer", "before-history"] as const) {
      expect(() => rollback(root, { by: "t", reason: "test reason", yes: true, acceptImageRegressions: true, failAt })).toThrow(new RegExp(failAt));
      const p = readPointer(root)!;
      // pointer is atomic: fully old (v) or fully new (base) - never a third state
      expect([v, base]).toContain(p.current);
      expect(drift(root, p.current).length === 0 || p.current === v).toBe(true);
      expect(vDirs()).toEqual(before); // immutable versions: a crash cannot alter a release
      expect(fs.existsSync(lockPath(root))).toBe(false); // lock released by the failing process
      expect(health(root).staging).toEqual([]); // staging dir cleaned in `finally`
      // heal and go back to the starting state for the next stage
      repair(root, { by: "t", yes: true });
      if (readPointer(root)!.current !== v) writePointer(root, { current: v, previous: base, publishedAt: "2026-12-08T00:00:00.000Z", publishedBy: "setup" });
      repair(root, { by: "t", yes: true });
      expect(health(root).srcDataDrift).toEqual([]);
    }
  }, T);

  it("mid-swap leaves src/data MIXED until repaired: it is detected (health, drift) and healed, never silent", () => {
    expect(() => rollback(root, { by: "t", reason: "test reason", yes: true, acceptImageRegressions: true, failAt: "mid-swap" })).toThrow(/mid-swap/);
    expect(readPointer(root)!.current).toBe(v); // pointer still the old release
    const mixed = drift(root, v);
    expect(mixed.length).toBeGreaterThan(0);
    expect(mixed.length).toBeLessThan(DATA_FILES.length);
    expect(health(root).ok).toBe(false);
    const rep = repair(root, { by: "t", yes: true });
    expect(rep.after.ok).toBe(true);
    expect(drift(root, v)).toEqual([]);
  }, T);

  it("a kill -9 (stale lock of a dead pid + leftover staging dir) does not block the next run; repair reports and removes the staging dir", () => {
    fs.writeFileSync(lockPath(root), JSON.stringify({ pid: 2 ** 22 + 12345, owner: "ingest rollback", at: "2026-12-08T00:00:00.000Z" }));
    const stage = path.join(root, ".ingest", "staging-99999-deadbeef");
    fs.mkdirSync(stage, { recursive: true });
    fs.writeFileSync(path.join(stage, "catalog.json"), "{ partial");
    expect(health(root)).toMatchObject({ ok: false, staging: ["staging-99999-deadbeef"] });
    const rep = repair(root, { by: "t", yes: true }); // takes the stale lock over
    expect(rep.before.staging).toHaveLength(1);
    expect(rep.after.ok).toBe(true);
    expect(fs.existsSync(stage)).toBe(false);
    expect(fs.existsSync(lockPath(root))).toBe(false);
  }, T);

  it("a lock held by a live process refuses a second writer and leaves the data untouched", () => {
    const release = acquireLock(root, "other writer");
    try {
      const snap = srcBytes(root);
      expect(() => rollback(root, { by: "t", reason: "test reason", yes: true })).toThrow(LockError);
      expect(srcBytes(root)).toEqual(snap);
      expect(readPointer(root)!.current).toBe(v);
    } finally {
      release();
    }
  }, T);
});

// ------------------------------------------------------------------ P2 idempotent re-run, P3 resume
describe("P2 idempotent re-run and P3 resume from the run manifest", () => {
  let rootA: string;
  let first: RunOut;
  let base: string;

  beforeAll(() => {
    rootA = freshCurrent("r3-idem-a");
    base = readPointer(rootA)!.current;
    first = runToDatasets(rootA);
  }, T);

  it("P2: re-running the identical command executes only the report, adds no version, moves no pointer, changes no byte", () => {
    const v = asm(first).version;
    expect(asm(first).inDatasets).toBe(true);
    const versions = listVersions(rootA);
    const bytes = versionBytes(rootA, v);
    const src = srcBytes(rootA);
    const again = runPipeline(rootA, { source: FIXTURE_RUN, today: TODAY });
    expect(again.runId).toBe(first.runId);
    expect(again.executed).toEqual(["report"]);
    expect(listVersions(rootA)).toEqual(versions);
    expect(versionBytes(rootA, v)).toEqual(bytes);
    expect(srcBytes(rootA)).toEqual(src);
    expect(readPointer(rootA)!.current).toBe(base); // a run never moves the pointer (publish is a separate human step)
  }, T);

  it("P2: a run with different options (homeOrder) never rewrites the first version; the pointer stays (duplicate detection: see ingest-publish > the same extraction is not ingested twice)", () => {
    const v = asm(first).version;
    const bytes = versionBytes(rootA, v);
    const r = runPipeline(rootA, { source: FIXTURE_RUN, today: TODAY, homeOrder: 1 });
    expect(r.runId).not.toBe(first.runId);
    expect(asm(r).version).not.toBe(v); // different bytes => a different immutable version
    expect(versionBytes(rootA, v)).toEqual(bytes);
    expect(readPointer(rootA)!.current).toBe(base);
  }, T);

  it("P2: the same input in an independent repository copy yields byte-identical version files (deterministic build)", () => {
    const rootB = freshCurrent("r3-idem-b");
    const b = runToDatasets(rootB);
    expect(asm(b).version).toBe(asm(first).version);
    expect(versionBytes(rootB, asm(b).version)).toEqual(versionBytes(rootA, asm(first).version));
  }, T);

  it("P3: a run interrupted after `identity` resumes from its manifest, skips the finished steps and ends identical to an uninterrupted run", () => {
    const rootC = freshCurrent("r3-resume");
    const done = runToDatasets(rootC);
    const v = asm(done).version;
    const expected = versionBytes(rootC, v);
    // simulate a crash after the `identity` step: later steps never ran, their version never reached datasets/
    const stateFile = path.join(rootC, ".ingest", "runs", done.runId, "run.json");
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const order = Object.keys(st.steps);
    const cut = order.indexOf("identity");
    for (const n of order.slice(cut + 1)) Object.assign(st.steps[n], { status: "pending", inputHash: null, outputHash: null, output: null, finishedAt: null });
    st.status = "running";
    fs.writeFileSync(stateFile, JSON.stringify(st));
    fs.rmSync(path.join(rootC, "datasets", v), { recursive: true });
    expect(listVersions(rootC)).not.toContain(v);

    const resumed = runPipeline(rootC, { source: "", resume: done.runId });
    expect(resumed.state.status).toBe("done");
    for (const n of order.slice(0, cut + 1)) if (n !== "report") expect(resumed.skipped).toContain(n);
    expect(resumed.executed).toContain("assemble");
    expect(resumed.executed).not.toContain("normalise");
    expect(resumed.executed).not.toContain("identity");
    expect(asm(resumed).version).toBe(v);
    expect(versionBytes(rootC, v)).toEqual(expected);
    expect(versionBytes(rootC, v)).toEqual(versionBytes(rootA, asm(first).version)); // same as the uninterrupted run in root A
    expect(readRunState(rootC, done.runId).steps.assemble.status).toBe("done");
  }, T);
});

// ------------------------------------------------------------------ P4 rollback guards + attribution (M4)
describe("P4 rollback guards and attribution", () => {
  let root: string;
  let base: string;
  let v: string;
  beforeAll(() => {
    root = fresh("r3-rollback");
    base = readPointer(root)!.current;
    v = forgeVersion(root, touchS8);
    signOff(root, v);
    syncSrcData(root, v);
    writePointer(root, { current: v, previous: base, publishedAt: "2026-12-08T00:00:00.000Z", publishedBy: "setup" });
  });

  it("refuses without --by (even with --yes), refuses an unknown or malformed target, and changes nothing", () => {
    const snap = srcBytes(root);
    expect(rollback(root, { yes: true }).done).toBe(false);
    expect(rollback(root, { yes: true, by: "true", reason: "test reason" }).refused.join()).toMatch(/--by <name> is required/); // a bare flag is not a name
    expect(() => rollback(root, { to: "20261201-ffffffffffff", by: "t", reason: "test reason", yes: true })).toThrow(/unknown dataset version/);
    expect(() => rollback(root, { to: "../../etc", by: "t", reason: "test reason", yes: true })).toThrow(/unknown dataset version/);
    expect(readPointer(root)!.current).toBe(v);
    expect(srcBytes(root)).toEqual(snap);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("refuses a target whose files no longer match its manifest (tampered release)", () => {
    const f = path.join(root, "datasets", base, "id-aliases.json");
    const orig = fs.readFileSync(f);
    fs.appendFileSync(f, " ");
    try {
      const plan = rollback(root, { by: "t", reason: "test reason", yes: true });
      expect(plan.done).toBe(false);
      expect(plan.refused.join()).toMatch(/does not match its manifest hash/);
      expect(readPointer(root)!.current).toBe(v);
    } finally {
      fs.writeFileSync(f, orig);
    }
  }, T);

  it("records who, from, to and when in the append-only history, and the pointer keeps the rolled-back version as `previous`", () => {
    const res = rollback(root, { by: "  alice  ", reason: "test reason", yes: true, acceptImageRegressions: true });
    expect(res).toMatchObject({ done: true, from: v, to: base });
    const h = readHistory(root);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ action: "rollback", from: v, to: base, by: "alice" });
    expect(Number.isNaN(Date.parse(h[0].at))).toBe(false);
    expect(readPointer(root)).toMatchObject({ current: base, previous: v, publishedBy: "alice" });
    expect(drift(root, base)).toEqual([]);
    expect(listVersions(root)).toContain(v); // nothing deleted
  }, T);

  it("records the reason (trimmed, capped at 200); a missing, empty or bare --reason refuses and moves nothing", () => {
    const pointerBefore = readPointer(root)!.current;
    const historyBefore = readHistory(root).length;
    for (const reason of [undefined, "", "   "]) {
      const plan = rollback(root, { by: "t", reason, yes: true });
      expect(plan.done).toBe(false);
      expect(plan.refused.join()).toMatch(/--reason "<text>" is required/);
    }
    expect(readPointer(root)!.current).toBe(pointerBefore);
    expect(readHistory(root)).toHaveLength(historyBefore);
    rollback(root, { by: "t", reason: "  " + "x".repeat(300) + "  ", yes: true });
    const last = readHistory(root).at(-1)!;
    expect(last.reason).toBe("x".repeat(200));
    // entries written before this field existed stay readable
    expect(({ at: "a", action: "rollback", from: "x", to: "y", by: "z" } as HistoryEntry).reason).toBeUndefined();
  }, T);
});

// ------------------------------------------------------------------ P5 review accept limited to what the reviewer saw (M3)
describe("P5 review accept is limited to the fields and the content the reviewer saw", () => {
  let root: string;
  let runId: string;
  const enc = (r: string[]) => r.map((c) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",");

  function sheetWith(edit: (row: string[], ix: (n: string) => number) => void): string {
    const rows = parseCsv(exportReviewCsv(root, runId));
    const header = rows[0];
    const ix = (n: string) => header.indexOf(n);
    const row = rows.find((r) => r[ix("reason")] === "price_disagreement")!;
    edit(row, ix);
    const file = path.join(root, `sheet-${Math.random().toString(16).slice(2)}.csv`);
    fs.writeFileSync(file, [header, row].map(enc).join("\r\n") + "\r\n");
    return file;
  }

  beforeAll(() => {
    root = fresh("r3-review");
    runId = runPipeline(root, { source: FIXTURE_RUN, dryRun: true, today: TODAY }).runId;
  }, T);

  it("every field a reviewer may set is a column of the exported sheet (closed set); fields never shown are refused", () => {
    const shown = parseCsv(exportReviewCsv(root, runId))[0];
    for (const field of ["name", "brand", "variant", "priceCents", "regularPriceCents", "discountPercent", "loyaltyPriceCents", "validFrom", "validTo", "conditions", "category"])
      expect(shown).toContain(field);
    for (const field of ["origin", "qualityMarks", "lowest30DayPriceCents", "validitySource", "catalogId", "id", "productId", "imageSrc", "__proto__", "constructor", "state"]) {
      const file = sheetWith((row, ix) => {
        row[ix("decision")] = "accept";
        row[ix("field")] = field;
        row[ix("value")] = field === "qualityMarks" ? "Bio" : "1";
      });
      const before = fs.existsSync(path.join(root, ".ingest", "runs", runId, "overrides.jsonl")) ? fs.readFileSync(path.join(root, ".ingest", "runs", runId, "overrides.jsonl"), "utf8") : "";
      const res = applyReview(root, runId, file, "rev", "2026-12-08T00:00:00.000Z");
      expect(res.applied, field).toBe(0); // a row is applied entirely or not at all: the accept is not recorded either
      expect(res.problems, field).toHaveLength(1);
      const after = fs.existsSync(path.join(root, ".ingest", "runs", runId, "overrides.jsonl")) ? fs.readFileSync(path.join(root, ".ingest", "runs", runId, "overrides.jsonl"), "utf8") : "";
      expect(after, field).toBe(before);
    }
  }, T);

  it("an accept with a shown field writes exactly that field + the state, attributed to the reviewer", () => {
    const file = sheetWith((row, ix) => {
      row[ix("decision")] = "accept";
      row[ix("field")] = "priceCents";
      row[ix("value")] = "219";
    });
    expect(applyReview(root, runId, file, "rev", "2026-12-08T00:00:00.000Z")).toMatchObject({ applied: 2, problems: [] });
    const lines = fs.readFileSync(path.join(root, ".ingest", "runs", runId, "overrides.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.field).sort()).toEqual(["priceCents", "state"]);
    expect(lines.every((l) => l.by === "rev")).toBe(true);
  }, T);

  // The record is accepted with a reviewer value, then the extraction is changed in place (same pdf, same groupId).
  it("a sheet exported before the record changed is refused row by row and records nothing (stale accept)", () => {
    const src = path.join(root, "fixtures", "stale");
    fs.mkdirSync(src, { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_RUN, "run.json"), path.join(src, "run.json"));
    fs.copyFileSync(path.join(FIXTURE_RUN, "records.jsonl"), path.join(src, "records.jsonl"));
    const opts = { source: src, dryRun: true, today: TODAY };
    const r1 = runPipeline(root, opts);
    const rows = parseCsv(exportReviewCsv(root, r1.runId));
    const ix = (n: string) => rows[0].indexOf(n);
    const row = rows.find((r) => r[ix("reason")] === "price_disagreement")!;
    expect(row[ix("fingerprint")]).toMatch(/^[0-9a-f]{16}$/);
    row[ix("decision")] = "accept";
    row[ix("field")] = "priceCents";
    row[ix("value")] = "219";
    const sheet = path.join(root, "stale-sheet.csv");
    fs.writeFileSync(sheet, [rows[0], row].map(enc).join("\n") + "\n");
    // the record is re-extracted in place after the sheet was exported
    const groupId = row[ix("key")].split(":").slice(1).join(":");
    const lines = fs.readFileSync(path.join(src, "records.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let changed = 0;
    for (const rec of lines) if (rec.source?.groupId === groupId && rec.fields?.priceCents) { rec.fields.priceCents.value = 777; changed++; }
    expect(changed).toBeGreaterThan(0);
    fs.writeFileSync(path.join(src, "records.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    // the run re-reads its source (a run skips unchanged steps, so the extraction steps are reset by hand)
    const runJson = path.join(root, ".ingest", "runs", r1.runId, "run.json");
    const st = JSON.parse(fs.readFileSync(runJson, "utf8"));
    for (const n of Object.keys(st.steps)) Object.assign(st.steps[n], { status: "pending", inputHash: null, outputHash: null, output: null, finishedAt: null });
    fs.writeFileSync(runJson, JSON.stringify(st, null, 2));
    expect(runPipeline(root, opts).runId).toBe(r1.runId);
    expect(fs.readFileSync(path.join(root, ".ingest", "runs", r1.runId, "review.json"), "utf8")).toContain("777");
    const ovFile = path.join(root, ".ingest", "runs", r1.runId, "overrides.jsonl");
    const before = fs.existsSync(ovFile) ? fs.readFileSync(ovFile, "utf8") : "";
    const res = applyReview(root, r1.runId, sheet, "rev", "2026-12-08T00:00:00.000Z");
    expect(res.applied).toBe(0);
    expect(res.problems.join()).toMatch(/record changed since review export/);
    expect(fs.existsSync(ovFile) ? fs.readFileSync(ovFile, "utf8") : "").toBe(before);
  }, T);

  it("an accept or field change without a fingerprint is refused; a fresh sheet is accepted", () => {
    const src = path.join(root, "fixtures", "fresh");
    fs.mkdirSync(src, { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_RUN, "run.json"), path.join(src, "run.json"));
    fs.copyFileSync(path.join(FIXTURE_RUN, "records.jsonl"), path.join(src, "records.jsonl"));
    const r1 = runPipeline(root, { source: src, dryRun: true, today: TODAY });
    const rows = parseCsv(exportReviewCsv(root, r1.runId));
    const ix = (n: string) => rows[0].indexOf(n);
    const row = rows.find((r) => r[ix("reason")] === "price_disagreement")!;
    row[ix("decision")] = "accept";
    row[ix("field")] = "priceCents";
    row[ix("value")] = "219";
    const write = (name: string) => {
      const f = path.join(root, name);
      fs.writeFileSync(f, [rows[0], row].map(enc).join("\n") + "\n");
      return f;
    };
    const fp = row[ix("fingerprint")];
    row[ix("fingerprint")] = "";
    const missing = applyReview(root, r1.runId, write("nofp.csv"), "rev");
    expect(missing.applied).toBe(0);
    expect(missing.problems.join()).toMatch(/record changed since review export/);
    row[ix("fingerprint")] = fp;
    const ok = applyReview(root, r1.runId, write("fp.csv"), "rev");
    expect(ok.problems).toEqual([]);
    expect(ok.applied).toBeGreaterThan(0);
  }, T);
});

// ------------------------------------------------------------------ P6 reported, not dropped (see header for the main proofs)
describe("P6 schema-invalid lines are counted and reported", () => {
  it("the run report names the invalid lines and the gate says unresolved", () => {
    const root = fresh("r3-invalid");
    const src = path.join(root, "fixtures", "inv");
    fs.mkdirSync(src, { recursive: true });
    fs.copyFileSync(path.join(FIXTURE_RUN, "run.json"), path.join(src, "run.json"));
    fs.writeFileSync(path.join(src, "records.jsonl"), fs.readFileSync(path.join(FIXTURE_RUN, "records.jsonl"), "utf8").trimEnd() + "\n{not json\n");
    const r = runPipeline(root, { source: src, dryRun: true, today: TODAY });
    const counts = r.state.steps.normalise.output!.counts as Record<string, number>;
    expect(counts.invalid).toBe(1);
    expect(counts.records).toBe(7); // the 7 valid ones are all still counted; the bad line is extra, not a replacement
    const review = r.state.steps.review.output as { invalidRecords: number };
    expect(review.invalidRecords).toBe(1);
    const gate = r.state.steps.publish_gate.output as { publishable: boolean; reasons: string[] };
    expect(gate.publishable).toBe(false);
    expect(gate.reasons.join("\n")).toMatch(/schema-invalid records\.jsonl line/);
    expect(fs.readFileSync(path.join(r.dir, "report.md"), "utf8")).toMatch(/invalid/i);
  }, T);
});

// ------------------------------------------------------------------ P7 ids never disappear without idAliases
describe("P7 a product id present in the previous release cannot vanish without an alias", () => {
  let root: string;
  let removedId: string;
  const dropHistoricalProduct = (withAlias: boolean) => (t: ReturnType<typeof readVersionTexts>) => {
    const d = parseTexts(t);
    const target = d.historical.products.find((p) => !d.catalog.products.some((q) => q.id === p.id) && d.historical.offers.filter((o) => o.productId === p.id).length === 0) ?? d.historical.products.at(-1)!;
    removedId = target.id;
    const keep = d.historical.products.filter((p) => p.id !== target.id);
    const offers = d.historical.offers.filter((o) => o.productId !== target.id);
    const gone = new Set(d.historical.offers.filter((o) => o.productId === target.id).map((o) => o.id));
    const out = { ...t };
    const hist = { ...d.historical, products: keep, offers, placements: d.historical.placements.filter((pl) => !gone.has(pl.offerId)) };
    out["historical.json"] = JSON.stringify(hist) + "\n";
    if (withAlias) {
      const survivor = keep[0].id;
      const aliases = { ...d.aliases, aliases: { ...d.aliases.aliases, [target.id]: survivor, ...Object.fromEntries([...gone].map((g) => [g, d.historical.offers.find((o) => o.productId === survivor)?.id ?? survivor])) } };
      out["id-aliases.json"] = JSON.stringify(aliases, null, 2) + "\n";
    }
    return out;
  };

  beforeAll(() => {
    root = fresh("r3-ids");
  });

  it("a version that drops a product id without an alias is refused by publish (and its manifest says validation failed)", () => {
    const v = forgeVersion(root, dropHistoricalProduct(false));
    const pointer = readPointer(root)!.current;
    const plan = publish(root, v, { yes: true, by: "t" });
    expect(plan.done).toBe(false);
    expect(plan.diff!.lostIds).toContain(removedId);
    expect(plan.refused.join("\n")).toMatch(/would stop resolving/);
    expect(plan.refused.join("\n")).toMatch(/compatibility/);
    expect(readPointer(root)!.current).toBe(pointer);
    expect(drift(root)).toEqual([]);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("the same removal carried by idAliases is not a compatibility refusal (other gates, e.g. the human audit, still apply)", () => {
    const v = forgeVersion(root, dropHistoricalProduct(true), "2026-12-09");
    const plan = publish(root, v, { by: "t" });
    expect(plan.diff!.lostIds).toEqual([]);
    expect(plan.refused.join("\n")).not.toMatch(/would stop resolving|compatibility/);
    expect(plan.diff!.aliases.added).toContain(removedId);
    expect(plan.refused.join("\n")).toMatch(/no human audit/); // still not publishable without the audit
  }, T);

  it("removing an existing alias is refused too (aliases are append-only)", () => {
    const withAlias = forgeVersion(root, dropHistoricalProduct(true), "2026-12-11");
    syncSrcData(root, withAlias);
    writePointer(root, { current: withAlias, previous: readPointer(root)!.current, publishedAt: "2026-12-11T00:00:00.000Z", publishedBy: "setup" });
    const v = forgeVersion(root, (t) => ({ ...t, "id-aliases.json": JSON.stringify({ ...parseTexts(t).aliases, aliases: {} }, null, 2) + "\n" }), "2026-12-12");
    const plan = publish(root, v, { by: "t" });
    expect(plan.diff!.aliases.removed).toContain(removedId);
    expect(plan.refused.join("\n")).toMatch(/alias removed|would stop resolving/);
  }, T);
});

// ------------------------------------------------------------------ keep helpers referenced
describe("sanity", () => {
  it("the temp roots live under the OS temp dir, never in the worktree", () => {
    for (const r of roots) expect(path.relative(os.tmpdir(), r).startsWith("..")).toBe(false);
    expect(readSrcTexts(roots[0])["catalog.json"].length).toBeGreaterThan(0);
  });
});
