import { describe, expect, it } from "vitest";
import {
  EARTH_RADIUS_M,
  formatDistance,
  haversineMeters,
  isInSloveniaBox,
  isValidPoint,
  matchesFilter,
  rankStores,
  storePoint,
} from "@/lib/stores/geo";
import type { StoreFormat, StoreRecord, StoreService } from "@/lib/stores/types";

const LJ = { lat: 46.0514, lng: 14.506 };
const MB = { lat: 46.5576, lng: 15.6455 };

function store(id: string, over: Partial<StoreRecord> = {}): StoreRecord {
  return {
    storeId: id,
    externalId: null,
    name: `Test ${id}`,
    format: "SPAR",
    street: "Testna ulica 1",
    postalCode: "1000",
    city: "Testno mesto",
    lat: LJ.lat,
    lng: LJ.lng,
    hours: null,
    services: null,
    officialUrl: null,
    source: { kind: "spar-website", ref: "https://example.com/test", note: null },
    verifiedAt: "2026-12-01",
    active: true,
    ...over,
  };
}

describe("haversineMeters", () => {
  it("Ljubljana -> Maribor is about 104.07 km (computed independently)", () => {
    const d = haversineMeters(LJ, MB);
    expect(d).toBeGreaterThan(104_000);
    expect(d).toBeLessThan(104_150);
  });
  it("zero distance for identical points", () => {
    expect(haversineMeters(LJ, LJ)).toBe(0);
  });
  it("is symmetric", () => {
    expect(haversineMeters(LJ, MB)).toBeCloseTo(haversineMeters(MB, LJ), 6);
  });
  it("antipodal points are about pi * R apart", () => {
    const d = haversineMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 180 });
    expect(d).toBeCloseTo(Math.PI * EARTH_RADIUS_M, 0);
    const d2 = haversineMeters({ lat: 90, lng: 0 }, { lat: -90, lng: 0 });
    expect(d2).toBeCloseTo(Math.PI * EARTH_RADIUS_M, 0);
  });
  it("one degree of latitude is about 111.2 km", () => {
    const d = haversineMeters({ lat: 46, lng: 14 }, { lat: 47, lng: 14 });
    expect(d).toBeGreaterThan(111_000);
    expect(d).toBeLessThan(111_400);
  });
});

describe("isValidPoint", () => {
  it("accepts normal and boundary points", () => {
    expect(isValidPoint(LJ)).toBe(true);
    expect(isValidPoint({ lat: 90, lng: 180 })).toBe(true);
    expect(isValidPoint({ lat: -90, lng: -180 })).toBe(true);
    expect(isValidPoint({ lat: 0, lng: 0 })).toBe(true);
  });
  it("rejects NaN, infinity, out of range, missing, null", () => {
    expect(isValidPoint({ lat: NaN, lng: 14 })).toBe(false);
    expect(isValidPoint({ lat: 46, lng: NaN })).toBe(false);
    expect(isValidPoint({ lat: Infinity, lng: 14 })).toBe(false);
    expect(isValidPoint({ lat: 90.0001, lng: 14 })).toBe(false);
    expect(isValidPoint({ lat: 46, lng: -180.5 })).toBe(false);
    expect(isValidPoint({ lat: 46 })).toBe(false);
    expect(isValidPoint(null)).toBe(false);
    expect(isValidPoint(undefined)).toBe(false);
    expect(isValidPoint({ lat: "46" as unknown as number, lng: 14 })).toBe(false);
  });
});

describe("isInSloveniaBox", () => {
  it("accepts Slovenian cities", () => {
    expect(isInSloveniaBox(LJ)).toBe(true);
    expect(isInSloveniaBox(MB)).toBe(true);
    expect(isInSloveniaBox({ lat: 45.548, lng: 13.73 })).toBe(true); // Koper
  });
  it("rejects foreign points and swapped lat/lng", () => {
    expect(isInSloveniaBox({ lat: 48.85, lng: 2.35 })).toBe(false);
    expect(isInSloveniaBox({ lat: 14.506, lng: 46.0514 })).toBe(false);
    expect(isInSloveniaBox({ lat: 47.5, lng: 14.5 })).toBe(false);
  });
});

describe("storePoint", () => {
  it("null when coordinates missing or invalid", () => {
    expect(storePoint({ lat: null, lng: null })).toBeNull();
    expect(storePoint({ lat: 46, lng: null })).toBeNull();
    expect(storePoint({ lat: 120, lng: 14 })).toBeNull();
    expect(storePoint({ lat: 46, lng: 14 })).toEqual({ lat: 46, lng: 14 });
  });
});

describe("rankStores", () => {
  const near = store("test-near", { lat: 46.06, lng: 14.51 });
  const far = store("test-far", { lat: 46.5576, lng: 15.6455 });
  const mid = store("test-mid", { lat: 46.2, lng: 14.7 });

  it("orders nearest first", () => {
    const r = rankStores(LJ, [far, mid, near]);
    expect(r.map((x) => x.store.storeId)).toEqual(["test-near", "test-mid", "test-far"]);
    expect(r[0].distanceM).toBeLessThan(r[1].distanceM);
  });
  it("ties are broken by storeId", () => {
    const r = rankStores(LJ, [store("test-c"), store("test-a"), store("test-b")]);
    expect(r.map((x) => x.store.storeId)).toEqual(["test-a", "test-b", "test-c"]);
  });
  it("respects limit (including 0)", () => {
    expect(rankStores(LJ, [far, mid, near], { limit: 2 })).toHaveLength(2);
    expect(rankStores(LJ, [far, mid, near], { limit: 0 })).toHaveLength(0);
    expect(rankStores(LJ, [far, mid, near], { limit: -3 })).toHaveLength(0);
  });
  it("respects maxDistanceM", () => {
    const r = rankStores(LJ, [far, mid, near], { maxDistanceM: 50_000 });
    expect(r.map((x) => x.store.storeId)).toEqual(["test-near", "test-mid"]);
  });
  it("excludes inactive stores and stores without coordinates", () => {
    const r = rankStores(LJ, [
      store("test-off", { active: false }),
      store("test-nocoord", { lat: null, lng: null }),
      store("test-ok"),
    ]);
    expect(r.map((x) => x.store.storeId)).toEqual(["test-ok"]);
  });
  it("returns [] for an invalid origin", () => {
    expect(rankStores({ lat: NaN, lng: 14 }, [near])).toEqual([]);
  });

  describe("filters", () => {
    const stores = [
      store("test-spar", { format: "SPAR", services: ["parking"] }),
      store("test-inter", { format: "INTERSPAR", services: ["parking", "bakery", "atm"] }),
      store("test-city", { format: "SPAR_CITY", services: [] }),
      store("test-unknown", { format: "INTERSPAR", services: null }),
    ];
    const ids = (formats?: StoreFormat[], services?: StoreService[]) =>
      rankStores(LJ, stores, { formats, services }).map((x) => x.store.storeId);

    it("format filter is any-of", () => {
      expect(ids(["INTERSPAR", "SPAR_CITY"])).toEqual(["test-city", "test-inter", "test-unknown"]);
    });
    it("empty filters match all", () => {
      expect(ids([], [])).toHaveLength(4);
    });
    it("service filter is all-of", () => {
      expect(ids(undefined, ["parking", "bakery"])).toEqual(["test-inter"]);
      expect(ids(undefined, ["parking"])).toEqual(["test-inter", "test-spar"]);
    });
    it("unknown services (null) never matches a service filter", () => {
      expect(ids(undefined, ["parking"])).not.toContain("test-unknown");
      expect(ids(["INTERSPAR"], ["atm"])).toEqual(["test-inter"]);
    });
    it("matchesFilter rejects inactive even without filter", () => {
      expect(matchesFilter(store("test-x", { active: false }), undefined)).toBe(false);
      expect(matchesFilter(store("test-x"), undefined)).toBe(true);
    });
  });
});

describe("formatDistance", () => {
  it("formats metres rounded to 10 m", () => {
    expect(formatDistance(350)).toBe("350 m");
    expect(formatDistance(354)).toBe("350 m");
    expect(formatDistance(356)).toBe("360 m");
  });
  it("never shows less than 10 m", () => {
    expect(formatDistance(0)).toBe("10 m");
    expect(formatDistance(3)).toBe("10 m");
  });
  it("uses a decimal comma for 1-10 km", () => {
    expect(formatDistance(1200)).toBe("1,2 km");
    expect(formatDistance(1000)).toBe("1,0 km");
    expect(formatDistance(9400)).toBe("9,4 km");
  });
  it("whole km from 10 km", () => {
    expect(formatDistance(37_000)).toBe("37 km");
    expect(formatDistance(37_400)).toBe("37 km");
    expect(formatDistance(101_000)).toBe("101 km");
  });
  it("empty string for invalid input", () => {
    expect(formatDistance(NaN)).toBe("");
    expect(formatDistance(-5)).toBe("");
    expect(formatDistance(Infinity)).toBe("");
  });
});

describe("formatDistance unit boundaries", () => {
  it("switches units at the rounded boundary", () => {
    expect(formatDistance(999.6)).toBe("1,0 km");
    expect(formatDistance(994)).toBe("990 m");
    expect(formatDistance(9999)).toBe("10 km");
  });
});
