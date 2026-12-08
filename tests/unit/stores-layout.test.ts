import { describe, expect, it } from "vitest";
import { AISLE_UNKNOWN_TEXT, locateCategory, noLayoutProvider, storeLayoutSchema, type StoreLayout } from "@/lib/stores/layout";

const square = [[0, 0], [10, 0], [10, 10], [0, 10]];

function rawLayout(): Record<string, unknown> {
  return {
    storeId: "test-a",
    layoutVersion: "v1",
    validFrom: "2026-12-01",
    source: { ref: "https://example.com/layout", providedBy: "Test" },
    verifiedAt: "2026-12-01",
    floorPlan: { assetUrl: "/plans/test-a.svg", widthM: 60, heightM: 40 },
    entrances: [{ id: "e1", x: 0, y: 20, stepFree: true }],
    checkouts: [{ id: "c1", x: 5, y: 5, kind: "staffed" }],
    departments: [{ id: "dep-fruit", name: "Sadje in zelenjava", polygon: square }],
    aisles: [{ id: "a1", label: "Prehod 1", departmentId: "dep-fruit", polygon: square }],
    categoryAisles: [{ categoryId: "cat-apples", aisleIds: ["a1"] }],
    accessibility: { stepFree: true, notes: null },
  };
}
const valid = () => storeLayoutSchema.parse(rawLayout()) as StoreLayout;

describe("storeLayoutSchema", () => {
  it("accepts a minimal valid layout", () => {
    expect(storeLayoutSchema.safeParse(rawLayout()).success).toBe(true);
  });
  it("rejects an aisle with an unknown department", () => {
    const l = rawLayout();
    (l.aisles as Record<string, unknown>[])[0].departmentId = "dep-nope";
    const r = storeLayoutSchema.safeParse(l);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("dep-nope");
  });
  it("rejects a category mapped to an unknown aisle", () => {
    const l = rawLayout();
    (l.categoryAisles as Record<string, unknown>[])[0].aisleIds = ["ghost"];
    const r = storeLayoutSchema.safeParse(l);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("ghost");
  });
  it("rejects an entrance outside the floor plan", () => {
    const l = rawLayout();
    (l.entrances as Record<string, unknown>[])[0].x = 61;
    expect(storeLayoutSchema.safeParse(l).success).toBe(false);
    const l2 = rawLayout();
    (l2.entrances as Record<string, unknown>[])[0].y = -1;
    expect(storeLayoutSchema.safeParse(l2).success).toBe(false);
  });
  it("rejects a checkout outside the floor plan", () => {
    const l = rawLayout();
    (l.checkouts as Record<string, unknown>[])[0].y = 41;
    expect(storeLayoutSchema.safeParse(l).success).toBe(false);
  });
  it("rejects missing entrances, degenerate polygons and bad ids", () => {
    const a = rawLayout();
    a.entrances = [];
    expect(storeLayoutSchema.safeParse(a).success).toBe(false);
    const b = rawLayout();
    (b.departments as Record<string, unknown>[])[0].polygon = [[0, 0], [1, 1]];
    expect(storeLayoutSchema.safeParse(b).success).toBe(false);
    const c = rawLayout();
    c.storeId = "Bad ID";
    expect(storeLayoutSchema.safeParse(c).success).toBe(false);
  });
});

describe("locateCategory", () => {
  it("null layout -> unknown/no_layout", () => {
    expect(locateCategory(null, "cat-apples")).toEqual({ kind: "unknown", reason: "no_layout", text: AISLE_UNKNOWN_TEXT });
  });
  it("unmapped category", () => {
    const r = locateCategory(valid(), "cat-other");
    expect(r).toMatchObject({ kind: "unknown", reason: "category_unmapped" });
    expect((r as { text: string }).text.length).toBeGreaterThan(0);
  });
  it("mapped category -> aisles with department names", () => {
    expect(locateCategory(valid(), "cat-apples")).toEqual({
      kind: "aisle",
      storeId: "test-a",
      layoutVersion: "v1",
      aisles: [{ id: "a1", label: "Prehod 1", departmentName: "Sadje in zelenjava" }],
    });
  });
});

describe("noLayoutProvider", () => {
  it("returns null for any store", async () => {
    expect(await noLayoutProvider.getLayout("test-a")).toBeNull();
    expect(await noLayoutProvider.getLayout("despar-koper-ankaranska-2")).toBeNull();
  });
});
