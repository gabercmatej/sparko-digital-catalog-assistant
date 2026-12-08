import { describe, expect, it } from "vitest";
import { DESPAR_KOPER_STORE_ID, offerScope, scopeAtStore, storeMatchText, type OfferScope } from "@/lib/stores/applicability";

describe("offerScope", () => {
  it.each([
    ["V INTERSPARIH IN HIPERMARKETIH SPAR", "interspar_and_hypermarkets"],
    ["V INTERSPARIH", "interspar_only"],
    ["SAMO V INTERSPARIH", "interspar_only"],
    ["Ni na voljo v vseh naših trgovinah.", "limited_unspecified"],
    ["Samo v trgovini DESPAR Koper.", "despar_koper_only"],
    ["Spletna ponudba za ČRNI PETEK, do torka 1. 12.", "online_only"],
  ] as [string, OfferScope][])("offer note %j -> %s", (note, expected) => {
    expect(offerScope({ offerNote: note })).toBe(expected);
    expect(offerScope({ catalogAvailability: note })).toBe(expected);
  });
  it("retailer-only cases", () => {
    expect(offerScope({ retailer: "despar" })).toBe("despar_koper_only");
    expect(offerScope({ retailer: "interspar" })).toBe("interspar_only");
    expect(offerScope({ retailer: "spar-online" })).toBe("online_only");
    expect(offerScope({ retailer: "spar" })).toBe("national");
  });
  it("null and empty -> national", () => {
    expect(offerScope({})).toBe("national");
    expect(offerScope({ offerNote: null, catalogAvailability: null, retailer: null })).toBe("national");
    expect(offerScope({ offerNote: "" })).toBe("national");
  });
  it("combines offer note and catalog availability", () => {
    expect(offerScope({ offerNote: null, catalogAvailability: "Samo v trgovini DESPAR Koper." })).toBe("despar_koper_only");
    expect(offerScope({ offerNote: "V INTERSPARIH", catalogAvailability: "Ni na voljo v vseh naših trgovinah." })).toBe("interspar_only");
  });
});

describe("scopeAtStore", () => {
  const sp = { storeId: "test-sp", format: "SPAR" as const };
  const inter = { storeId: "test-inter", format: "INTERSPAR" as const };
  const city = { storeId: "test-city", format: "SPAR_CITY" as const };
  const des = { storeId: "test-des", format: "DESPAR" as const };
  const koper = { storeId: DESPAR_KOPER_STORE_ID, format: "DESPAR" as const };

  it("null store -> unknown for every scope", () => {
    for (const s of ["national", "interspar_only", "interspar_and_hypermarkets", "despar_koper_only", "online_only", "limited_unspecified"] as OfferScope[])
      expect(scopeAtStore(s, null)).toBe("unknown");
  });
  it("national", () => {
    expect(scopeAtStore("national", sp)).toBe("applies");
    expect(scopeAtStore("national", inter)).toBe("applies");
    expect(scopeAtStore("national", city)).toBe("applies");
    expect(scopeAtStore("national", des)).toBe("unknown");
  });
  it("interspar_only", () => {
    expect(scopeAtStore("interspar_only", inter)).toBe("applies");
    expect(scopeAtStore("interspar_only", sp)).toBe("not_at_this_store");
    expect(scopeAtStore("interspar_only", des)).toBe("not_at_this_store");
  });
  it("interspar_and_hypermarkets", () => {
    expect(scopeAtStore("interspar_and_hypermarkets", inter)).toBe("applies");
    expect(scopeAtStore("interspar_and_hypermarkets", sp)).toBe("unknown");
    expect(scopeAtStore("interspar_and_hypermarkets", city)).toBe("not_at_this_store");
    expect(scopeAtStore("interspar_and_hypermarkets", des)).toBe("not_at_this_store");
  });
  it("despar_koper_only", () => {
    expect(scopeAtStore("despar_koper_only", koper)).toBe("applies");
    expect(scopeAtStore("despar_koper_only", des)).toBe("not_at_this_store");
    expect(scopeAtStore("despar_koper_only", inter)).toBe("not_at_this_store");
  });
  it("online_only never applies at a physical store; limited is unknown", () => {
    expect(scopeAtStore("online_only", inter)).toBe("not_at_this_store");
    expect(scopeAtStore("limited_unspecified", inter)).toBe("unknown");
  });
});

describe("storeMatchText", () => {
  it("applies always disclaims stock", () => {
    const t = storeMatchText("applies", "Test trgovina");
    expect(t).toContain("zaloge");
    expect(t).toContain("Test trgovina");
  });
  it("other states", () => {
    expect(storeMatchText("not_at_this_store", "X")).toContain("ne velja");
    expect(storeMatchText("unknown", "X")).toContain("Ni znano");
    expect(storeMatchText("not_at_this_store", "X")).not.toMatch(/velja tudi/);
  });
});
