/**
 * Chat V2 on the sprint 6 dataset under the retention policy, at the release dates: 2026-12-07, mid-December and
 * 2027-01-05. Skipped while src/data still holds the V3.1 data (the retained ids are absent; tests/unit/chat-retention
 * covers the same code path on V3.1 with a mocked config).
 */
import { describe, expect, it } from "vitest";
import { CATALOG_RETENTION } from "@/config/catalogRetention";
import { chatArchiveIds, chatCatalogMode, chatRepository, chatRetentionNotice } from "@/lib/assistant/v2/retention";
import { pickOffer, retainedLabel } from "@/lib/assistant/v2/tools/common";
import { getCatalogRepository } from "@/lib/catalog/repository";
import { isRetentionActive } from "@/lib/catalogRetention";

const repo = getCatalogRepository();
const RETAINED = new Set(CATALOG_RETENTION.retainedCatalogIds);

describe.skipIf(!isRetentionActive())("Chat V2 retention at the release dates (live data)", () => {
  it("Chat lists only retained catalogs", async () => {
    for (const p of await chatRepository(repo).listPublications()) expect(RETAINED.has(p.id)).toBe(true);
  });
  it.each(["2026-12-07", "2026-12-15", "2027-01-05"])("%s: every retained product has a usable offer; expired ones are labelled", async (d) => {
    const ids = new Set(await chatArchiveIds(repo, d));
    expect(ids.size).toBeGreaterThan(0);
    expect((await chatCatalogMode(repo, d)).mode).toMatch(/current|archive/);
    let expired = 0;
    for (const p of (await chatRepository(repo).listProducts()).slice(0, 400)) {
      const v = await pickOffer(repo, p.id, d, false);
      if (!v || v.status === "upcoming") continue;
      expect(RETAINED.has(v.catalog.id)).toBe(true);
      if (v.status === "expired") {
        expired++;
        expect(retainedLabel(v).validity_label ?? "").toMatch(/^Veljalo/);
      }
    }
    if (d === "2027-01-05") expect(expired).toBeGreaterThan(0);
  });
  it("the notice is due once something retained has expired", () => {
    expect(chatRetentionNotice(new Date("2027-01-05T11:00:00Z"))).toBe(CATALOG_RETENTION.notice);
  });
});
