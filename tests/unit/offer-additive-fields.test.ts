import { describe, expect, it } from "vitest";
import raw from "@/data/catalog.json";
import { catalogDataSchema, offerPromotionSchema, offerSchema } from "@/lib/schemas";

/** S7 P6: lowestPrice30dCents and promotions are additive and optional; existing data keeps parsing unchanged. */
const base = (raw as { offers: Record<string, unknown>[] }).offers[0];

describe("offer additive fields (S7)", () => {
  it("published data without the new fields still parses", () => {
    expect(catalogDataSchema.safeParse(raw).success).toBe(true);
    expect(offerSchema.safeParse(base).success).toBe(true);
  });

  it("accepts null and printed values", () => {
    expect(offerSchema.safeParse({ ...base, lowestPrice30dCents: null, promotions: null }).success).toBe(true);
    const ok = offerSchema.safeParse({
      ...base,
      lowestPrice30dCents: 199,
      promotions: [
        { kind: "multi_buy", text: "3 za 2", buy: 3, pay: 2 },
        { kind: "nth_item_discount", text: "2. izdelek -50 %", nth: 2, percent: 50 },
        { kind: "gift", text: "Darilo ob nakupu" },
      ],
    });
    expect(ok.success).toBe(true);
  });

  it("rejects inconsistent promotions and non-positive prices", () => {
    expect(offerPromotionSchema.safeParse({ kind: "multi_buy", text: "2 za 3", buy: 2, pay: 3 }).success).toBe(false);
    expect(offerPromotionSchema.safeParse({ kind: "multi_buy", text: "3 za 2" }).success).toBe(false);
    expect(offerPromotionSchema.safeParse({ kind: "nth_item_discount", text: "-50 %", percent: 50 }).success).toBe(false);
    expect(offerPromotionSchema.safeParse({ kind: "other", text: "" }).success).toBe(false);
    expect(offerSchema.safeParse({ ...base, lowestPrice30dCents: 0 }).success).toBe(false);
  });
});
