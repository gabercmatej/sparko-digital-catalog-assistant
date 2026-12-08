/**
 * Review L7: the C1 fixture can be rewritten with SPARKO_WRITE_SNAPSHOT=1, which would make the C1 comparison pass
 * against whatever the code sends today. This pin makes that visible: the fixture's content hash is a constant in the
 * code, so a regenerated fixture fails here until someone changes the constant on purpose (and explains it in review).
 * The fixture was generated on a checkout of the live release 41f5bd0 and must not change while legacy is the default.
 * What this pins: only the fixture FILE (its content hash), not any runtime behaviour. The runtime comparison is in
 * v2-core-legacy-snapshot.test.ts (model request) and v2-legacy-search-output-pin.test.ts (search tool output).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const FIXTURE = join(__dirname, "..", "fixtures", "legacy-41f5bd0-model-surface.json");
/** sha256 of JSON.stringify(JSON.parse(fixture)) — independent of line endings and indentation. */
const FIXTURE_CONTENT_SHA = "2d85633294798a2c31a9ea854a55fe895cd8749e140994d01d897e921c13ab4c";

describe("C1 fixture file content hash is pinned (review L7; no runtime behaviour)", () => {
  it("the 41f5bd0 model-surface fixture has not been regenerated", () => {
    const parsed = JSON.parse(readFileSync(FIXTURE, "utf8")) as { source: string; sha: string; surface: unknown[] };
    expect(parsed.source).toBe("41f5bd0");
    expect(parsed.surface.length).toBe(3);
    expect(createHash("sha256").update(JSON.stringify(parsed)).digest("hex")).toBe(FIXTURE_CONTENT_SHA);
  });
});
