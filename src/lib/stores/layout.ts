/**
 * In-store layout DATA CONTRACT + adapter. There are no real SPAR floor plans in the app: the default provider
 * returns null and callers must say that the exact aisle is unknown. The symbolic demo map
 * (src/lib/demo/storeMap.ts) is NOT a StoreLayout and must never be served through this interface.
 *
 * Coordinates: metres in the floor plan's own frame, origin top-left, x to the right, y down.
 * Pure (zod only), client-safe.
 */
import { z } from "zod";
import { storeIdSchema } from "./schema";

const point = z.tuple([z.number().finite(), z.number().finite()]);
const polygon = z.array(point).min(3);
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);

export const storeLayoutSchema = z
  .object({
    storeId: storeIdSchema,
    layoutVersion: z.string().min(1).max(40),
    validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    source: z.object({ ref: z.string().min(3), providedBy: z.string().min(2) }),
    verifiedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    floorPlan: z.object({
      /** SVG/PNG under public/ or an approved CDN; SPAR must grant usage rights. */
      assetUrl: z.string().min(1),
      widthM: z.number().positive(),
      heightM: z.number().positive(),
      floor: z.number().int().default(0),
    }),
    entrances: z.array(z.object({ id, x: z.number(), y: z.number(), stepFree: z.boolean().nullable() })).min(1),
    checkouts: z.array(z.object({ id, x: z.number(), y: z.number(), kind: z.enum(["staffed", "self", "mixed"]) })),
    departments: z.array(z.object({ id, name: z.string().min(2), polygon })).min(1),
    aisles: z.array(z.object({ id, label: z.string().min(1), departmentId: id, polygon })),
    /** App/SPAR taxonomy category id -> aisle ids. */
    categoryAisles: z.array(z.object({ categoryId: z.string().min(1), aisleIds: z.array(id).min(1) })),
    accessibility: z.object({ stepFree: z.boolean().nullable(), notes: z.string().nullable() }),
  })
  .superRefine((l, ctx) => {
    const deps = new Set(l.departments.map((d) => d.id));
    const aisles = new Set(l.aisles.map((a) => a.id));
    for (const a of l.aisles)
      if (!deps.has(a.departmentId)) ctx.addIssue({ code: "custom", path: ["aisles"], message: `prehod ${a.id}: neznan oddelek ${a.departmentId}` });
    for (const c of l.categoryAisles)
      for (const a of c.aisleIds)
        if (!aisles.has(a)) ctx.addIssue({ code: "custom", path: ["categoryAisles"], message: `kategorija ${c.categoryId}: neznan prehod ${a}` });
    const inside = (x: number, y: number) => x >= 0 && y >= 0 && x <= l.floorPlan.widthM && y <= l.floorPlan.heightM;
    for (const e of [...l.entrances, ...l.checkouts])
      if (!inside(e.x, e.y)) ctx.addIssue({ code: "custom", path: ["entrances"], message: `${e.id} je zunaj tlorisa` });
  });

export type StoreLayout = z.infer<typeof storeLayoutSchema>;

/** Adapter boundary: a future SPAR-provided source (file drop, API) implements this. */
export interface StoreLayoutProvider {
  getLayout(storeId: string): Promise<StoreLayout | null>;
}

/** Default: no real floor plans exist. */
export const noLayoutProvider: StoreLayoutProvider = { getLayout: async () => null };

export type ProductLocation =
  | { kind: "aisle"; storeId: string; layoutVersion: string; aisles: { id: string; label: string; departmentName: string }[] }
  | { kind: "unknown"; reason: "no_layout" | "category_unmapped"; text: string };

export const AISLE_UNKNOWN_TEXT = "Natančnega prehoda za to trgovino ne poznamo, ker tlorisov trgovin še nimamo.";

export function locateCategory(layout: StoreLayout | null, categoryId: string): ProductLocation {
  if (!layout) return { kind: "unknown", reason: "no_layout", text: AISLE_UNKNOWN_TEXT };
  const map = layout.categoryAisles.find((c) => c.categoryId === categoryId);
  if (!map) return { kind: "unknown", reason: "category_unmapped", text: "Za ta izdelek v tlorisu te trgovine ni označenega prehoda." };
  const deps = new Map(layout.departments.map((d) => [d.id, d.name]));
  const aisles = layout.aisles
    .filter((a) => map.aisleIds.includes(a.id))
    .map((a) => ({ id: a.id, label: a.label, departmentName: deps.get(a.departmentId) ?? "" }));
  return { kind: "aisle", storeId: layout.storeId, layoutVersion: layout.layoutVersion, aisles };
}
