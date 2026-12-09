/**
 * R6 review fixes (sprint 7): repair / publish re-run / rollback only copy a validated, audited release into src/data
 * (R6-03); the pointer names only an existing version id (R6-05); the legacy exemption is bound to a content digest
 * (R6-04); stale-lock takeover is atomic (R6-06). Runs on temp copies of the repository data in the sprint 6 release state (makeSprint6Root) or a temp
 * dir; nothing here touches the worktree data.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyAudit, auditStatus, csvCell, exportAudit, LEGACY_VERSIONS, parseCsv } from "../../scripts/ingest/lib/audit";
import { computeVersion, drift, fileHashes, filesDigest, readManifest, readPointer, readVersionTexts, verifyVersion, writePointer } from "../../scripts/ingest/lib/dataset";
import { acquireLock, LockError, lockPath, readLock, takeOverStale, takeoverGuardPath } from "../../scripts/ingest/lib/lock";
import { DATA_FILES } from "../../scripts/ingest/lib/paths";
import { health, publish, readHistory, releaseRefusals, repair, rollback } from "../../scripts/ingest/lib/release";
import { makeSprint6Root, removeRoot } from "./helpers/ingestRoot";

const T = 300_000;
const roots: string[] = [];
const fresh = (label: string) => {
  const r = makeSprint6Root(label);
  roots.push(r);
  return r;
};
afterAll(() => roots.forEach(removeRoot));

type Texts = ReturnType<typeof readVersionTexts>;
/** A new immutable version built from `from` (valid manifest hashes); `validation` overrides its manifest's result. */
function forge(root: string, from: string, day: string, mutate: (t: Texts) => Texts, validation = true): string {
  const texts = mutate({ ...readVersionTexts(root, from) });
  const version = computeVersion(texts, day);
  const dir = path.join(root, "datasets", version);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of DATA_FILES) fs.writeFileSync(path.join(dir, f), texts[f]);
  const m = JSON.parse(JSON.stringify(readManifest(root, from)));
  m.version = version;
  m.files = fileHashes(texts);
  if (!validation) m.validation = { passed: false, checks: [{ name: "forged-failure", pass: false, detail: "test" }] };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2));
  return version;
}
const touch = (n: number) => (t: Texts) => ({ ...t, "future-promos.json": t["future-promos.json"] + "\n".repeat(n) });

/** Human audit sign-off of `version` (every sampled offer `ok`), against the current pointer as base. */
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
  expect(applyAudit(root, version, f, "auditor").passed).toBe(true);
}

const srcBytes = (root: string) => Object.fromEntries(DATA_FILES.map((f) => [f, fs.readFileSync(path.join(root, "src", "data", f))]));
const pointerBytes = (root: string) => fs.readFileSync(path.join(root, "datasets", "current.json"), "utf8");
const handEdit = (root: string, current: string, previous: string) =>
  writePointer(root, { current, previous, publishedAt: "2026-12-08T00:00:00.000Z", publishedBy: "hand-edit" });

describe("R6-03 repair / publish re-run / rollback copy only a validated, audited release", () => {
  let root: string;
  let base: string;
  let unaudited: string;
  let audited: string;
  let invalid: string;
  beforeAll(() => {
    root = fresh("r6-03");
    base = readPointer(root)!.current; // the grandfathered legacy version
    unaudited = forge(root, base, "2026-12-08", touch(1));
    audited = forge(root, base, "2026-12-09", touch(2));
    invalid = forge(root, base, "2026-12-10", touch(3), false);
    signOff(root, audited);
  }, T);

  it("a pointer hand-edited to a validated but unaudited version: repair refuses (plan and --yes) and changes nothing", () => {
    handEdit(root, unaudited, base);
    const src = srcBytes(root);
    const ptr = pointerBytes(root);
    expect(drift(root).length).toBeGreaterThan(0);
    const plan = repair(root, { by: "t" });
    expect(plan.done).toBe(false);
    expect(plan.refused.join("\n")).toMatch(/not a release that repair may copy into src\/data/);
    expect(plan.refused.join("\n")).toMatch(/has no human audit/);
    expect(plan.refused.join("\n")).toMatch(/ingest publish .* --yes --by/);
    const go = repair(root, { by: "t", yes: true });
    expect(go.done).toBe(false);
    expect(srcBytes(root)).toEqual(src);
    expect(pointerBytes(root)).toBe(ptr);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("publish <current> --yes (the re-sync path) refuses the same unaudited current", () => {
    handEdit(root, unaudited, base);
    const src = srcBytes(root);
    const plan = publish(root, unaudited, { yes: true, by: "t" });
    expect(plan.done).toBe(false);
    expect(plan.refused.join("\n")).toMatch(/no human audit/);
    expect(srcBytes(root)).toEqual(src);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("a version whose build validation failed is refused by repair", () => {
    handEdit(root, invalid, base);
    const plan = repair(root, { by: "t", yes: true });
    expect(plan.done).toBe(false);
    expect(plan.refused.join("\n")).toMatch(/failed its build validation \(forged-failure\)/);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("rollback --to an unaudited version is refused", () => {
    handEdit(root, base, base);
    const src = srcBytes(root);
    const plan = rollback(root, { to: unaudited, by: "t", reason: "test reason", yes: true });
    expect(plan.done).toBe(false);
    expect(plan.refused.join("\n")).toMatch(/no human audit/);
    expect(readPointer(root)!.current).toBe(base);
    expect(srcBytes(root)).toEqual(src);
  }, T);

  it("repair needs --by and --yes; without --yes it only prints the plan", () => {
    handEdit(root, audited, base);
    const src = srcBytes(root);
    expect(repair(root, { yes: true }).refused.join()).toMatch(/--by <name> is required/);
    const plan = repair(root, { by: "t" });
    expect(plan.refused).toEqual([]);
    expect(plan.done).toBe(false);
    expect(plan.audit.state).toBe("passed");
    expect(srcBytes(root)).toEqual(src);
    expect(readHistory(root)).toEqual([]);
  }, T);

  it("an audited version (pointer moved without a history line): repair re-syncs and the history records who and which audit", () => {
    handEdit(root, audited, base);
    const r = repair(root, { by: "operator", yes: true });
    expect(r.refused).toEqual([]);
    expect(r.done).toBe(true);
    expect(r.after.ok).toBe(true);
    expect(drift(root)).toEqual([]);
    const last = readHistory(root).at(-1)!;
    expect(last).toMatchObject({ action: "repair", to: audited, by: "operator", audit: { state: "passed", by: "auditor" } });
  }, T);

  it("the grandfathered legacy version still repairs (drift healed, audit recorded as legacy)", () => {
    handEdit(root, base, base);
    expect(drift(root).length).toBeGreaterThan(0);
    const r = repair(root, { by: "operator", yes: true });
    expect(r.done).toBe(true);
    expect(drift(root)).toEqual([]);
    expect(readHistory(root).at(-1)).toMatchObject({ action: "repair", to: base, audit: { state: "legacy" } });
  }, T);
});

describe("R6-05 the pointer may only name an existing version id (no path traversal)", () => {
  let root: string;
  beforeAll(() => {
    root = fresh("r6-05");
  }, T);

  it("a traversal path, a non-id and a well-formed but missing id are rejected by readPointer, health and repair", () => {
    const file = path.join(root, "datasets", "current.json");
    const good = fs.readFileSync(file, "utf8");
    const src = srcBytes(root);
    const p = JSON.parse(good);
    for (const [current, msg] of [
      ["../../x", /not a dataset version id/],
      ["..\..\src", /not a dataset version id/],
      ["20261207-F4075A9704DF", /not a dataset version id/],
      ["20991231-000000000000", /not a dataset version in datasets/],
    ] as const) {
      fs.writeFileSync(file, JSON.stringify({ ...p, current }));
      expect(() => readPointer(root)).toThrow(msg);
      expect(() => health(root)).toThrow(msg);
      expect(() => repair(root, { by: "t", yes: true })).toThrow(msg);
    }
    fs.writeFileSync(file, JSON.stringify({ ...p, previous: "../../x" }));
    expect(() => readPointer(root)).toThrow(/previous: not a dataset version id/);
    expect(() => writePointer(root, { ...p, current: "../x" })).toThrow();
    expect(srcBytes(root)).toEqual(src);
    fs.writeFileSync(file, good);
    expect(readPointer(root)!.current).toBe(p.current);
  }, T);
});

describe("R6-04 the legacy exemption is bound to the grandfathered bytes, not only to the id", () => {
  let root: string;
  let base: string;
  beforeAll(() => {
    root = fresh("r6-04");
    base = readPointer(root)!.current;
  }, T);

  it("the intact grandfathered version is legacy, and its pinned digest is the full hash its id abbreviates", () => {
    expect(LEGACY_VERSIONS[base]).toBeDefined();
    expect(filesDigest(readVersionTexts(root, base))).toBe(LEGACY_VERSIONS[base].filesSha256);
    expect(LEGACY_VERSIONS[base].filesSha256.slice(0, 12)).toBe(base.slice(9));
    expect(auditStatus(root, base)).toEqual({ state: "legacy", marker: "legacy-import" });
    expect(releaseRefusals(root, base)).toEqual([]);
  }, T);

  it("rewriting its files AND manifest under the same id loses the exemption: no audit, repair refuses", () => {
    const dir = path.join(root, "datasets", base);
    const texts = readVersionTexts(root, base);
    texts["future-promos.json"] += "\n";
    fs.writeFileSync(path.join(dir, "future-promos.json"), texts["future-promos.json"]);
    const m = readManifest(root, base);
    m.files = fileHashes(texts);
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m, null, 2));
    expect(verifyVersion(root, base)).toEqual([]); // the manifest alone no longer catches it
    expect(auditStatus(root, base).state).toBe("missing");
    expect(releaseRefusals(root, base).join()).toMatch(/has no human audit/);
    const src = srcBytes(root);
    const r = repair(root, { by: "t", yes: true });
    expect(r.done).toBe(false);
    expect(r.refused.join()).toMatch(/not a release that repair may copy/);
    expect(srcBytes(root)).toEqual(src);
  }, T);
});

describe("R6-06: stale-lock takeover is serialised and byte-checked", () => {
  const DEAD = 2 ** 22 + 12345;
  const stale = JSON.stringify({ pid: DEAD, owner: "crashed run", at: "2026-12-08T00:00:00.000Z" });
  let dir: string;
  const age = (file: string, seconds: number) => {
    const t = new Date(Date.now() - seconds * 1000);
    fs.utimesSync(file, t, t);
  };
  const plant = (raw: string) => {
    fs.mkdirSync(path.dirname(lockPath(dir)), { recursive: true });
    fs.writeFileSync(lockPath(dir), raw);
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-r6-lock-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a late taker that judged the same stale lock cannot remove the new holder's lock", () => {
    plant(stale);
    const release = acquireLock(dir, "A");
    try {
      expect(readLock(dir)?.owner).toBe("A");
      expect(takeOverStale(dir, stale)).toBe(true); // got the guard, but the bytes are no longer the stale ones
      expect(readLock(dir)?.owner).toBe("A");
      expect(fs.existsSync(takeoverGuardPath(dir))).toBe(false);
      expect(() => acquireLock(dir, "B")).toThrow(LockError);
    } finally {
      release();
    }
    expect(fs.existsSync(lockPath(dir))).toBe(false);
  });

  it("a live takeover guard blocks the takeover; one abandoned by a killed taker is cleared", () => {
    plant(stale);
    fs.writeFileSync(takeoverGuardPath(dir), "1");
    expect(() => acquireLock(dir, "B")).toThrow(/taking over/);
    expect(fs.readFileSync(lockPath(dir), "utf8")).toBe(stale);
    age(takeoverGuardPath(dir), 60);
    const release = acquireLock(dir, "B");
    expect(readLock(dir)?.owner).toBe("B");
    expect(fs.existsSync(takeoverGuardPath(dir))).toBe(false);
    release();
  });

  it("an unparseable lock is 'being created' while young, stale once old", () => {
    plant("");
    expect(() => acquireLock(dir, "C")).toThrow(/being created/);
    expect(fs.existsSync(lockPath(dir))).toBe(true);
    age(lockPath(dir), 60);
    const release = acquireLock(dir, "C");
    expect(readLock(dir)?.owner).toBe("C");
    release();
    expect(fs.existsSync(lockPath(dir))).toBe(false);
  });
});
