/**
 * S7 FINAL deferred RC1 items: L-R6-1 (repair without --yes is a plan, exit 2), L-R6-2 (an invalid pointer file is
 * reported by `status` / `health`, not a crash), L-R6-3 (a failed lock write leaves no fd and no half-written lock).
 * Temp copies of the repository data only (makeRoot).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { pointerState, readPointer } from "../../scripts/ingest/lib/dataset";
import { acquireLock, lockPath, readLock } from "../../scripts/ingest/lib/lock";
import { health } from "../../scripts/ingest/lib/release";
import { makeRoot, removeRoot, REPO } from "./helpers/ingestRoot";

const T = 120_000;
const roots: string[] = [];
const fresh = (label: string) => {
  const r = makeRoot(label);
  roots.push(r);
  return r;
};
afterAll(() => roots.forEach(removeRoot));

const TSX = path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
const CLI = path.join(REPO, "scripts", "ingest", "cli.ts");
function cli(root: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [TSX, CLI, "--root", root, ...args], { encoding: "utf8", timeout: T });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("L-R6-2 an invalid datasets/current.json is reported, not a crash", () => {
  it("pointerState / status report corrupt JSON (health throws) and change nothing", { timeout: T }, () => {
    const root = fresh("r6ptr");
    const f = path.join(root, "datasets", "current.json");
    fs.writeFileSync(f, "{ not json");
    expect(() => readPointer(root)).toThrow(/not valid JSON/);
    const st = pointerState(root);
    expect(st.pointer).toBeNull();
    expect(st.error).toMatch(/not valid JSON/);
    // health keeps the R6-05 contract (throws on an unusable pointer); the CLI status reports it instead
    expect(() => health(root)).toThrow(/not valid JSON/);
    const r = cli(root, "status");
    expect(r.code).toBe(1);
    expect(r.err).toBe("");
    const out = JSON.parse(r.out);
    expect(out.healthy).toBe(false);
    expect(out.pointer).toMatch(/^invalid \(/);
    expect(out.fix).toMatch(/nothing was changed/);
    expect(fs.readFileSync(f, "utf8")).toBe("{ not json");
  });
});

describe("L-R6-1 repair without --yes on an unhealthy tree is a plan only (exit 2)", () => {
  it("drifted src/data: plan exits 2 and changes nothing; healthy tree exits 0", { timeout: T }, () => {
    const root = fresh("r6rep");
    expect(cli(root, "repair", "--by", "tester").code).toBe(0);
    const f = path.join(root, "src", "data", "future-promos.json");
    const before = fs.readFileSync(f, "utf8") + "\n";
    fs.writeFileSync(f, before);
    const r = cli(root, "repair", "--by", "tester");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).next).toMatch(/^PLAN ONLY/);
    expect(r.err).toMatch(/plan only/);
    expect(fs.readFileSync(f, "utf8")).toBe(before);
  });
});

describe("L-R6-3 a failed lock write closes the fd and removes the half-written lock", () => {
  it("writeSync throwing inside acquireLock leaves no lock file; the next acquire works", () => {
    const root = fresh("r6lock");
    const spy = vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });
    const close = vi.spyOn(fs, "closeSync");
    try {
      expect(() => acquireLock(root, "test")).toThrow(/ENOSPC/);
      expect(close).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      close.mockRestore();
    }
    expect(fs.existsSync(lockPath(root))).toBe(false);
    const release = acquireLock(root, "test-2");
    expect(readLock(root)?.owner).toBe("test-2");
    release();
    expect(fs.existsSync(lockPath(root))).toBe(false);
  });
});
