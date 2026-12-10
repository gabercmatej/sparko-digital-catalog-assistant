/** S9 A4-03: the build marker records the dataset the build serves (scripts/e2e/dataset-marker.mjs). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { datasetMarker } from "../../scripts/e2e/dataset-marker.mjs";

const ROOT = path.resolve(__dirname, "..", "..");

describe("datasetMarker", () => {
  it("names datasets/current.json's version and hashes its manifest", () => {
    const ptr = JSON.parse(fs.readFileSync(path.join(ROOT, "datasets", "current.json"), "utf8"));
    const m = datasetMarker(ROOT);
    expect(m.dataset?.id).toBe(ptr.current);
    expect(m.dataset?.previous).toBe(ptr.previous ?? null);
    const want = createHash("sha256").update(fs.readFileSync(path.join(ROOT, "datasets", ptr.current, "manifest.json"))).digest("hex");
    expect(m.dataset?.manifestSha256).toBe(want);
  });

  it("never throws: no datasets/ -> dataset null with a reason", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-marker-"));
    try {
      const m = datasetMarker(dir);
      expect(m.dataset).toBeNull();
      expect(typeof m.datasetError).toBe("string");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a malformed pointer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-marker-"));
    try {
      fs.mkdirSync(path.join(dir, "datasets"));
      fs.writeFileSync(path.join(dir, "datasets", "current.json"), JSON.stringify({ current: "../etc" }));
      expect(datasetMarker(dir).dataset).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
