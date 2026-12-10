/** S9 A4-04: the ingest manifest builder's last fallback for sourcePdfSha256 is datasets/source-pdfs.json. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordedSourcePdfs } from "../../scripts/ingest/lib/dataset";

const ROOT = path.resolve(__dirname, "..", "..");

describe("recordedSourcePdfs", () => {
  it("reads every recorded catalog hash; an absent record gives an empty map", () => {
    const record = JSON.parse(fs.readFileSync(path.join(ROOT, "datasets", "source-pdfs.json"), "utf8"));
    const m = recordedSourcePdfs(ROOT);
    expect(m.size).toBe(Object.keys(record.catalogs).length);
    for (const [id, e] of Object.entries(record.catalogs as Record<string, { sha256: string }>)) expect(m.get(id)).toBe(e.sha256);
    expect(recordedSourcePdfs(path.join(ROOT, "no-such-dir")).size).toBe(0);
  });
});
