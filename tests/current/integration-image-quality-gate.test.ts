/**
 * A-04/A-02 (S7 final integration): a newly staged product can never reach a release without an image
 * state. The live catalog carries `image.quality` on every product; the legacy historical file does not
 * (pre-S7 catalogs), so the publish gate only checks products that are new versus the previous release or
 * belong to a catalog the previous release did not have. Render-time behaviour for legacy products is
 * unchanged (no quality ⇒ acceptable_source in ProductImage).
 */
import { describe, expect, it } from "vitest";
import { parseTexts, readSrcTexts, validateDataset } from "../../scripts/ingest/lib/dataset";
import type { Loaded } from "../../scripts/ingest/lib/types";

const ROOT = process.cwd();
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const check = (d: Loaded, prev: Loaded | null) => validateDataset(ROOT, d, prev).find((c) => c.name === "image_quality");

describe("A-04 image_quality publish gate", () => {
  const base = parseTexts(readSrcTexts(ROOT));

  it("the live catalog has an image state on every product", () => {
    expect(base.catalog.products.filter((p) => !p.image.quality)).toEqual([]);
  });

  it("passes when nothing is new", () => {
    expect(check(clone(base), base)?.pass).toBe(true);
  });

  it("fails for a NEW product without image.quality and names it", () => {
    const next = clone(base);
    const p = clone(next.catalog.products[0]);
    p.id = `${p.id}-a04new`;
    delete (p.image as { quality?: unknown }).quality;
    next.catalog.products.push(p);
    const c = check(next, base);
    expect(c?.pass).toBe(false);
    expect(c?.detail).toContain(`${p.id}: no image.quality`);
  });

  it("fails for an existing product that is offered by a NEW catalog and lost its state", () => {
    const prev = clone(base);
    const firstOffer = base.catalog.offers[0];
    // pretend the catalog of the first offer did not exist in the previous release
    prev.catalog.catalogs = prev.catalog.catalogs.filter((c) => c.id !== firstOffer.catalogId);
    const next = clone(base);
    const prod = next.catalog.products.find((p) => p.id === firstOffer.productId)!;
    delete (prod.image as { quality?: unknown }).quality;
    expect(check(next, prev)?.pass).toBe(false);
  });

  it("does not run without a previous release (rollback / bootstrap of legacy versions)", () => {
    const next = clone(base);
    delete (next.catalog.products[0].image as { quality?: unknown }).quality;
    expect(check(next, null)).toBeUndefined();
  });
});
