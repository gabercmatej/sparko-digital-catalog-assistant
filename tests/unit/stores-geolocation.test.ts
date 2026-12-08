import { afterEach, describe, expect, it, vi } from "vitest";
import {
  geoMessage,
  geoReducer,
  GEO_OPTIONS,
  initialGeoState,
  requestBrowserPosition,
  SLOW_AFTER_MS,
  type GeoEvent,
  type GeoState,
} from "@/lib/stores/geolocation";

const req = (requestId = 1, over: Partial<Extract<GeoEvent, { type: "REQUEST" }>> = {}): GeoEvent => ({ type: "REQUEST", requestId, supported: true, secure: true, ...over });
const requesting = (requestId = 1): GeoState => geoReducer(initialGeoState, req(requestId));
const pos = (lat: number, lng: number, accuracy: number | null, requestId = 1): GeoEvent => ({ type: "POSITION", requestId, lat, lng, accuracy });

describe("geoReducer", () => {
  it("idle -> requesting", () => {
    expect(requesting(7)).toEqual({ status: "requesting", requestId: 7, slow: false });
  });
  it("REQUEST while requesting is ignored", () => {
    const s = requesting(1);
    expect(geoReducer(s, req(2))).toBe(s);
  });
  it("insecure and unsupported", () => {
    expect(geoReducer(initialGeoState, req(1, { secure: false }))).toEqual({ status: "insecure" });
    expect(geoReducer(initialGeoState, req(1, { supported: false }))).toEqual({ status: "unsupported" });
    expect(geoReducer(initialGeoState, req(1, { supported: false, secure: false }))).toEqual({ status: "insecure" });
  });
  it("can request again after a failure", () => {
    expect(geoReducer({ status: "denied" }, req(2))).toEqual({ status: "requesting", requestId: 2, slow: false });
  });
  it("SLOW sets slow only for the current request", () => {
    expect(geoReducer(requesting(1), { type: "SLOW", requestId: 1 })).toEqual({ status: "requesting", requestId: 1, slow: true });
    const s = requesting(1);
    expect(geoReducer(s, { type: "SLOW", requestId: 9 })).toBe(s);
    expect(geoReducer(initialGeoState, { type: "SLOW", requestId: 1 })).toBe(initialGeoState);
  });
  it("POSITION success with accuracy thresholds", () => {
    expect(geoReducer(requesting(), pos(46.05, 14.5, 50))).toEqual({ status: "success", point: { lat: 46.05, lng: 14.5 }, accuracyM: 50, inaccurate: false, outsideSlovenia: false });
    expect(geoReducer(requesting(), pos(46.05, 14.5, 1000))).toMatchObject({ inaccurate: false });
    expect(geoReducer(requesting(), pos(46.05, 14.5, 1001))).toMatchObject({ inaccurate: true });
    expect(geoReducer(requesting(), pos(46.05, 14.5, null))).toMatchObject({ inaccurate: true, accuracyM: null });
    expect(geoReducer(requesting(), pos(46.05, 14.5, -5))).toMatchObject({ inaccurate: true, accuracyM: null });
    expect(geoReducer(requesting(), pos(46.05, 14.5, NaN))).toMatchObject({ inaccurate: true, accuracyM: null });
  });
  it("flags positions outside Slovenia", () => {
    expect(geoReducer(requesting(), pos(48.85, 2.35, 20))).toMatchObject({ status: "success", outsideSlovenia: true });
  });
  it("invalid coordinates -> unavailable", () => {
    expect(geoReducer(requesting(), pos(NaN, 14, 10))).toEqual({ status: "unavailable" });
    expect(geoReducer(requesting(), pos(100, 14, 10))).toEqual({ status: "unavailable" });
  });
  it("stale requestId ignored for POSITION and ERROR", () => {
    const s = requesting(2);
    expect(geoReducer(s, pos(46, 14, 10, 1))).toBe(s);
    expect(geoReducer(s, { type: "ERROR", requestId: 1, code: 1 })).toBe(s);
  });
  it("POSITION/ERROR outside requesting are ignored", () => {
    expect(geoReducer(initialGeoState, pos(46, 14, 10))).toBe(initialGeoState);
    const denied: GeoState = { status: "denied" };
    expect(geoReducer(denied, { type: "ERROR", requestId: 1, code: 3 })).toBe(denied);
  });
  it("ERROR codes", () => {
    expect(geoReducer(requesting(), { type: "ERROR", requestId: 1, code: 1 })).toEqual({ status: "denied" });
    expect(geoReducer(requesting(), { type: "ERROR", requestId: 1, code: 2 })).toEqual({ status: "unavailable" });
    expect(geoReducer(requesting(), { type: "ERROR", requestId: 1, code: 3 })).toEqual({ status: "timeout" });
    expect(geoReducer(requesting(), { type: "ERROR", requestId: 1, code: 99 })).toEqual({ status: "unavailable" });
  });
  it("RESET", () => {
    expect(geoReducer(requesting(), { type: "RESET" })).toEqual({ status: "idle" });
    expect(geoReducer({ status: "denied" }, { type: "RESET" })).toEqual({ status: "idle" });
  });
});

describe("geoMessage", () => {
  it("non-null for every failure state and requesting", () => {
    for (const s of [{ status: "denied" }, { status: "unavailable" }, { status: "timeout" }, { status: "unsupported" }, { status: "insecure" }] as GeoState[]) {
      expect(geoMessage(s)).toBeTruthy();
    }
    expect(geoMessage(requesting())).toContain("Iščem");
    expect(geoMessage(geoReducer(requesting(), { type: "SLOW", requestId: 1 }))).toContain("Še iščem");
  });
  it("null for idle and good success; messages for approximate/outside", () => {
    expect(geoMessage(initialGeoState)).toBeNull();
    expect(geoMessage(geoReducer(requesting(), pos(46.05, 14.5, 30)))).toBeNull();
    expect(geoMessage(geoReducer(requesting(), pos(46.05, 14.5, 5000)))).toContain("približna");
    expect(geoMessage(geoReducer(requesting(), pos(48.85, 2.35, 30)))).toContain("zunaj Slovenije");
  });
});

describe("requestBrowserPosition", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const fakeGeo = () => {
    const calls: { ok: PositionCallback; err: PositionErrorCallback; opts?: PositionOptions }[] = [];
    const geolocation = { getCurrentPosition: vi.fn((ok, err, opts) => calls.push({ ok, err, opts })) } as unknown as Geolocation;
    return { geolocation, calls };
  };

  it("dispatches REQUEST then POSITION on success", () => {
    const { geolocation, calls } = fakeGeo();
    const events: GeoEvent[] = [];
    requestBrowserPosition((e) => events.push(e), 3, { geolocation, secure: true });
    expect(events).toEqual([{ type: "REQUEST", requestId: 3, supported: true, secure: true }]);
    expect(calls[0].opts).toBe(GEO_OPTIONS);
    calls[0].ok({ coords: { latitude: 46.05, longitude: 14.5, accuracy: 20 } } as GeolocationPosition);
    expect(events[1]).toEqual({ type: "POSITION", requestId: 3, lat: 46.05, lng: 14.5, accuracy: 20 });
  });
  it("dispatches ERROR on failure", () => {
    const { geolocation, calls } = fakeGeo();
    const events: GeoEvent[] = [];
    requestBrowserPosition((e) => events.push(e), 4, { geolocation, secure: true });
    calls[0].err({ code: 1 } as GeolocationPositionError);
    expect(events[1]).toEqual({ type: "ERROR", requestId: 4, code: 1 });
  });
  it("never calls getCurrentPosition when insecure or unsupported", () => {
    const { geolocation } = fakeGeo();
    const events: GeoEvent[] = [];
    const cancel = requestBrowserPosition((e) => events.push(e), 1, { geolocation, secure: false });
    requestBrowserPosition((e) => events.push(e), 2, { geolocation: undefined, secure: true });
    expect(geolocation.getCurrentPosition).not.toHaveBeenCalled();
    expect(events).toEqual([
      { type: "REQUEST", requestId: 1, supported: true, secure: false },
      { type: "REQUEST", requestId: 2, supported: false, secure: true },
    ]);
    expect(() => cancel()).not.toThrow();
  });
  it("SLOW fires after SLOW_AFTER_MS, not after an answer or cancel", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const a = fakeGeo();
    const ev1: GeoEvent[] = [];
    requestBrowserPosition((e) => ev1.push(e), 1, { geolocation: a.geolocation, secure: true });
    vi.advanceTimersByTime(SLOW_AFTER_MS - 1);
    expect(ev1).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(ev1[1]).toEqual({ type: "SLOW", requestId: 1 });

    const b = fakeGeo();
    const ev2: GeoEvent[] = [];
    requestBrowserPosition((e) => ev2.push(e), 2, { geolocation: b.geolocation, secure: true });
    b.calls[0].ok({ coords: { latitude: 46, longitude: 14, accuracy: 5 } } as GeolocationPosition);
    vi.advanceTimersByTime(SLOW_AFTER_MS * 2);
    expect(ev2.map((e) => e.type)).toEqual(["REQUEST", "POSITION"]);

    const c = fakeGeo();
    const ev3: GeoEvent[] = [];
    const cancel = requestBrowserPosition((e) => ev3.push(e), 3, { geolocation: c.geolocation, secure: true });
    cancel();
    vi.advanceTimersByTime(SLOW_AFTER_MS * 2);
    expect(ev3.map((e) => e.type)).toEqual(["REQUEST"]);
  });
});
