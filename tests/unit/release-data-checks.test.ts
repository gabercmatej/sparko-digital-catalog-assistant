/** S9 Lead 4 release-check steps r/s/t (scripts/release/data-checks.mjs) + the reviewBy field (A4-01). */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOG_RETENTION, type CatalogRetentionConfig } from "@/config/catalogRetention";
import { isRetentionActive, isUserFacingCatalog, offerPhase, retentionNotice } from "@/lib/catalogRetention";
import { offers } from "@/lib/catalog";
import {
  ljubljanaToday, markerDatasetCheck, parseRetentionConfig, retentionReviewCheck, sourcePdfCheck,
} from "../../scripts/release/data-checks.mjs";

const ROOT = path.resolve(__dirname, "..", "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p));

describe("A4-01 retention reviewBy", () => {
  it("the production config has reviewBy unset (U-01 pending) and the parser reads it", () => {
    expect(CATALOG_RETENTION.reviewBy).toBeNull();
    const cfg = parseRetentionConfig(read("src/config/catalogRetention.ts").toString("utf8"));
    expect(cfg).toEqual({ enabled: CATALOG_RETENTION.enabled, reviewBy: null });
  });

  it("unset -> WARN (loud), past -> FAIL, near -> WARN, far -> PASS, disabled -> PASS", () => {
    const today = "2026-12-10";
    expect(retentionReviewCheck({ enabled: true, reviewBy: null }, today).status).toBe("WARN");
    expect(retentionReviewCheck({ enabled: true, reviewBy: null }, today).summary).toMatch(/NO review date/);
    expect(retentionReviewCheck({ enabled: true, reviewBy: "2026-12-09" }, today).status).toBe("FAIL");
    expect(retentionReviewCheck({ enabled: true, reviewBy: "2026-12-10" }, today).status).toBe("WARN"); // last day
    expect(retentionReviewCheck({ enabled: true, reviewBy: "2026-12-17" }, today).status).toBe("WARN");
    expect(retentionReviewCheck({ enabled: true, reviewBy: "2026-12-18" }, today).status).toBe("PASS");
    expect(retentionReviewCheck({ enabled: false, reviewBy: "2020-01-01" }, today).status).toBe("PASS");
    expect(retentionReviewCheck({ enabled: true, reviewBy: "10.12.2026" }, today).status).toBe("FAIL");
    expect(retentionReviewCheck({ enabled: true, reviewBy: undefined }, today).status).toBe("FAIL");
    expect(retentionReviewCheck({ enabled: undefined, reviewBy: null }, today).status).toBe("FAIL");
  });

  it("parses a set date and a missing field", () => {
    expect(parseRetentionConfig('enabled: true,\n  reviewBy: "2027-01-15",')).toEqual({ enabled: true, reviewBy: "2027-01-15" });
    expect(parseRetentionConfig("enabled: false,")).toEqual({ enabled: false, reviewBy: undefined });
    // Comments that mention `enabled: false` (as the real config's doc comment does) must not be read as code.
    expect(parseRetentionConfig("/** set `enabled: false` here */\n  enabled: true, // not `enabled: false`\n  reviewBy: null,")).toEqual({ enabled: true, reviewBy: null });
  });

  it("reviewBy never changes runtime behaviour (a passed date is ignored by the runtime)", () => {
    const past: CatalogRetentionConfig = { ...CATALOG_RETENTION, reviewBy: "2000-01-01" };
    const now = new Date("2027-03-01T12:00:00Z");
    expect(isRetentionActive(past)).toBe(isRetentionActive(CATALOG_RETENTION));
    expect(retentionNotice(now, past)).toBe(retentionNotice(now, CATALOG_RETENTION));
    for (const id of CATALOG_RETENTION.retainedCatalogIds) expect(isUserFacingCatalog(id, past)).toBe(isUserFacingCatalog(id, CATALOG_RETENTION));
    for (const o of offers.slice(0, 50)) expect(offerPhase(o, now, past)).toBe(offerPhase(o, now, CATALOG_RETENTION));
  });

  it("ljubljanaToday uses the Ljubljana calendar day", () => {
    expect(ljubljanaToday(new Date("2026-12-10T23:30:00Z"))).toBe("2026-12-11");
    expect(ljubljanaToday(new Date("2026-12-10T22:30:00Z"))).toBe("2026-12-10");
  });
});

describe("A4-04 canonical source PDF record", () => {
  const record = JSON.parse(read("datasets/source-pdfs.json").toString("utf8"));
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const hashOnDisk = (p: string) => (fs.existsSync(path.join(ROOT, p)) ? sha(read(p)) : null);

  it("covers every retained catalog with its published copy, and the published bytes match", () => {
    for (const id of CATALOG_RETENTION.retainedCatalogIds) {
      expect(record.catalogs[id]?.path).toBe(`public/catalog/${id}/katalog.pdf`);
    }
    const r = sourcePdfCheck(record, CATALOG_RETENTION.retainedCatalogIds, hashOnDisk);
    expect(r.status).toBe("PASS");
  });

  it("absent PDFs skip gracefully; a different hash, a missing id or a bad entry FAILs", () => {
    const ids = ["a", "b"];
    const rec = { catalogs: { a: { path: "x/a.pdf", sha256: "a".repeat(64) }, b: { path: "x/b.pdf", sha256: "b".repeat(64) } } };
    const absent = sourcePdfCheck(rec, ids, () => null);
    expect(absent.status).toBe("PASS");
    expect(absent.summary).toMatch(/0 source PDF\(s\) verified, 2 skipped/);
    expect(sourcePdfCheck(rec, ids, (p: string) => (p === "x/a.pdf" ? "a".repeat(64) : "c".repeat(64))).status).toBe("FAIL");
    expect(sourcePdfCheck(rec, [...ids, "c"], () => null).status).toBe("FAIL");
    expect(sourcePdfCheck({ catalogs: { a: { path: "x", sha256: "short" } } }, [], () => null).status).toBe("FAIL");
    expect(sourcePdfCheck(null, ids, () => null).status).toBe("FAIL");
  });

  it("a manifest hash must agree; a null manifest hash is only a note", () => {
    const rec = { catalogs: { a: { path: "x/a.pdf", sha256: "a".repeat(64) } } };
    expect(sourcePdfCheck(rec, ["a"], () => "a".repeat(64), { a: "f".repeat(64) }).status).toBe("FAIL");
    const n = sourcePdfCheck(rec, ["a"], () => "a".repeat(64), { a: null });
    expect(n.status).toBe("PASS");
    expect(n.details.join(" ")).toMatch(/next publish/);
  });
});

describe("A4-03 build marker dataset check", () => {
  it("PASS on match, FAIL on another dataset, WARN without marker or id", () => {
    expect(markerDatasetCheck({ dataset: { id: "20261210-a", manifestSha256: "x" } }, "20261210-a").status).toBe("PASS");
    expect(markerDatasetCheck({ dataset: { id: "20261210-a" } }, "20261210-b").status).toBe("FAIL");
    expect(markerDatasetCheck(null, "20261210-a").status).toBe("WARN");
    expect(markerDatasetCheck({ kind: "real" }, "20261210-a").status).toBe("WARN");
    expect(markerDatasetCheck({ dataset: null, datasetError: "boom" }, "x").details[0]).toMatch(/boom/);
  });
});
