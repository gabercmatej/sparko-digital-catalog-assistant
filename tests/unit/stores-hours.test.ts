import { describe, expect, it } from "vitest";
import {
  easterSunday,
  formatRanges,
  holidayName,
  hoursStatus,
  hoursStatusText,
  isValidRange,
  ljubljanaMoment,
  slovenianHolidays,
} from "@/lib/stores/hours";
import type { StoreHours, TimeRange, WeeklyHours } from "@/lib/stores/types";

const week = (r: TimeRange[] | null): WeeklyHours => ({ mon: r, tue: r, wed: r, thu: r, fri: r, sat: r, sun: r });
const R = (open: string, close: string): TimeRange => ({ open, close });

function hours(over: Partial<StoreHours> = {}): StoreHours {
  return {
    regular: week([R("07:00", "20:00")]),
    temporary: [],
    special: [],
    specialVerifiedThrough: "2026-12-31",
    ...over,
  };
}

// 2026-12-08 is a Tuesday, not a holiday. Ljubljana = UTC+1 in winter.
const at = (hhmmLocal: string, date = "2026-12-08") => {
  const [h, m] = hhmmLocal.split(":").map(Number);
  return new Date(Date.parse(`${date}T00:00:00Z`) + (h * 60 + m - 60) * 60_000);
};

describe("ljubljanaMoment", () => {
  it("handles the spring DST jump (2026-03-29 01:00Z)", () => {
    expect(ljubljanaMoment(new Date("2026-03-29T00:30:00Z"))).toMatchObject({ date: "2026-03-29", minutes: 90, weekday: "sun" });
    expect(ljubljanaMoment(new Date("2026-03-29T01:30:00Z"))).toMatchObject({ date: "2026-03-29", minutes: 3 * 60 + 30 });
  });
  it("handles the autumn DST fallback (2026-10-25 01:00Z)", () => {
    expect(ljubljanaMoment(new Date("2026-10-25T00:30:00Z")).minutes).toBe(2 * 60 + 30); // CEST
    expect(ljubljanaMoment(new Date("2026-10-25T01:30:00Z")).minutes).toBe(2 * 60 + 30); // CET
  });
  it("a UTC instant can be the next day in Ljubljana", () => {
    expect(ljubljanaMoment(new Date("2026-12-08T23:30:00Z"))).toEqual({ date: "2026-12-09", weekday: "wed", minutes: 30 });
  });
  it("summer offset is +2", () => {
    expect(ljubljanaMoment(new Date("2026-07-01T10:00:00Z")).minutes).toBe(12 * 60);
  });
});

describe("easterSunday / holidays", () => {
  it("computes Easter", () => {
    expect(easterSunday(2025)).toBe("2025-04-20");
    expect(easterSunday(2026)).toBe("2026-04-05");
    expect(easterSunday(2027)).toBe("2027-03-28");
  });
  it("lists Slovenian public holidays", () => {
    const h = slovenianHolidays(2026);
    expect(h.has("2026-04-06")).toBe(true); // Easter Monday
    expect(h.has("2026-05-24")).toBe(true); // Pentecost = Easter + 49
    expect(h.has("2026-12-25")).toBe(true);
    expect(h.has("2026-12-26")).toBe(true);
    expect(h.has("2026-02-08")).toBe(true);
    expect(h.has("2026-12-08")).toBe(false);
  });
  it("holidayName", () => {
    expect(holidayName("2026-12-25")).toBe("božič");
    expect(holidayName("2026-12-24")).toBeNull();
  });
  it("Easter 2027 based holidays move", () => {
    expect(slovenianHolidays(2027).has("2027-03-29")).toBe(true);
    expect(slovenianHolidays(2027).has("2027-05-16")).toBe(true);
  });
});

describe("isValidRange", () => {
  it("validates", () => {
    expect(isValidRange(R("07:00", "20:00"))).toBe(true);
    expect(isValidRange(R("08:00", "24:00"))).toBe(true);
    expect(isValidRange(R("20:00", "07:00"))).toBe(false);
    expect(isValidRange(R("07:00", "07:00"))).toBe(false);
    expect(isValidRange(R("24:00", "24:00"))).toBe(false);
    expect(isValidRange(R("7:00", "20:00"))).toBe(false);
  });
});

describe("hoursStatus", () => {
  it("null hours -> unknown/no_hours", () => {
    const s = hoursStatus(null, at("12:00"));
    expect(s).toMatchObject({ state: "unknown", reason: "no_hours", basis: "none", ranges: null });
  });
  it("open with verified specials", () => {
    const s = hoursStatus(hours(), at("12:00"));
    expect(s).toMatchObject({ state: "open", closesAt: "20:00", opensAt: null, basis: "regular", reason: null, date: "2026-12-08" });
  });
  it("before opening -> closed with opensAt", () => {
    expect(hoursStatus(hours(), at("06:00"))).toMatchObject({ state: "closed", opensAt: "07:00", closesAt: null });
  });
  it("opening minute is open, closing minute is closed", () => {
    expect(hoursStatus(hours(), at("07:00")).state).toBe("open");
    expect(hoursStatus(hours(), at("19:59")).state).toBe("open");
    expect(hoursStatus(hours(), at("20:00")).state).toBe("closed");
  });
  it("after close -> closed, no opensAt", () => {
    expect(hoursStatus(hours(), at("21:00"))).toMatchObject({ state: "closed", opensAt: null });
  });
  it("specialVerifiedThrough null -> unknown/special_unverified, ranges still returned", () => {
    const s = hoursStatus(hours({ specialVerifiedThrough: null }), at("12:00"));
    expect(s).toMatchObject({ state: "unknown", reason: "special_unverified", ranges: [R("07:00", "20:00")], closesAt: null });
  });
  it("specialVerifiedThrough earlier than the date -> unknown", () => {
    const s = hoursStatus(hours({ specialVerifiedThrough: "2026-12-07" }), at("12:00"));
    expect(s).toMatchObject({ state: "unknown", reason: "special_unverified" });
    expect(s.ranges).toEqual([R("07:00", "20:00")]);
  });
  it("specialVerifiedThrough equal to the date is enough", () => {
    expect(hoursStatus(hours({ specialVerifiedThrough: "2026-12-08" }), at("12:00")).state).toBe("open");
  });
  it("public holiday without special entry -> unknown/holiday_unverified", () => {
    const s = hoursStatus(hours(), at("12:00", "2026-12-25"));
    expect(s).toMatchObject({ state: "unknown", reason: "holiday_unverified", holiday: "božič" });
    expect(s.ranges).toEqual([R("07:00", "20:00")]);
  });
  it("special entry closed all day overrides regular", () => {
    const h = hours({ special: [{ date: "2026-12-08", ranges: [], note: "inventura" }] });
    expect(hoursStatus(h, at("12:00"))).toMatchObject({ state: "closed", basis: "special", opensAt: null, note: "inventura", ranges: [] });
  });
  it("special entry with shortened hours works on a holiday and without verification", () => {
    const h = hours({ specialVerifiedThrough: null, special: [{ date: "2026-12-25", ranges: [R("08:00", "12:00")], note: null }] });
    expect(hoursStatus(h, at("11:00", "2026-12-25"))).toMatchObject({ state: "open", closesAt: "12:00", basis: "special" });
    expect(hoursStatus(h, at("13:00", "2026-12-25"))).toMatchObject({ state: "closed", opensAt: null });
  });
  it("temporary schedule overrides regular only within from..to", () => {
    const h = hours({ temporary: [{ from: "2026-12-01", to: "2026-12-10", weekly: week([R("09:00", "15:00")]), note: "prenova" }] });
    expect(hoursStatus(h, at("16:00", "2026-12-08"))).toMatchObject({ state: "closed", basis: "temporary", note: "prenova" });
    expect(hoursStatus(h, at("14:00", "2026-12-08"))).toMatchObject({ state: "open", closesAt: "15:00", basis: "temporary" });
    expect(hoursStatus(h, at("10:00", "2026-12-01")).basis).toBe("temporary");
    expect(hoursStatus(h, at("10:00", "2026-12-10")).basis).toBe("temporary");
    expect(hoursStatus(h, at("16:00", "2026-12-11"))).toMatchObject({ state: "open", basis: "regular", closesAt: "20:00" });
    expect(hoursStatus(h, at("16:00", "2026-11-30")).basis).toBe("regular");
  });
  it("day null -> unknown/day_unknown", () => {
    const h = hours({ regular: { ...week([R("07:00", "20:00")]), tue: null } });
    expect(hoursStatus(h, at("12:00"))).toMatchObject({ state: "unknown", reason: "day_unknown", ranges: null });
  });
  it("regular null without specials -> unknown/no_hours", () => {
    expect(hoursStatus(hours({ regular: null }), at("12:00"))).toMatchObject({ state: "unknown", reason: "no_hours" });
  });
  it("closed day (empty ranges) -> closed", () => {
    const h = hours({ regular: { ...week([R("07:00", "20:00")]), tue: [] } });
    expect(hoursStatus(h, at("12:00"))).toMatchObject({ state: "closed", opensAt: null, ranges: [] });
  });
  it("split ranges", () => {
    const h = hours({ regular: week([R("14:00", "19:00"), R("07:00", "12:00")]) });
    expect(hoursStatus(h, at("10:00"))).toMatchObject({ state: "open", closesAt: "12:00" });
    expect(hoursStatus(h, at("12:30"))).toMatchObject({ state: "closed", opensAt: "14:00" });
    expect(hoursStatus(h, at("14:00"))).toMatchObject({ state: "open", closesAt: "19:00" });
    expect(hoursStatus(h, at("19:30"))).toMatchObject({ state: "closed", opensAt: null });
  });
  it('close "24:00"', () => {
    const h = hours({ regular: week([R("08:00", "24:00")]) });
    expect(hoursStatus(h, new Date("2026-12-08T22:30:00Z"))).toMatchObject({ state: "open", closesAt: "24:00", date: "2026-12-08" });
  });
  it("uses Ljubljana date for the weekday lookup", () => {
    const h = hours({ regular: { ...week([R("00:00", "24:00")]), wed: [] } });
    // 2026-12-08T23:30Z is already Wednesday 00:30 in Ljubljana
    expect(hoursStatus(h, new Date("2026-12-08T23:30:00Z"))).toMatchObject({ state: "closed", date: "2026-12-09" });
  });
});

describe("hoursStatusText / formatRanges", () => {
  it("only says Odprto when state is open", () => {
    const cases: (StoreHours | null)[] = [
      null,
      hours(),
      hours({ specialVerifiedThrough: null }),
      hours({ regular: null }),
      hours({ regular: { ...week([R("07:00", "20:00")]), tue: null } }),
      hours({ regular: week([]) }),
    ];
    for (const c of cases) {
      for (const t of [at("03:00"), at("12:00"), at("22:00"), at("12:00", "2026-12-25")]) {
        const s = hoursStatus(c, t);
        const text = hoursStatusText(s);
        expect(text.startsWith("Odprto")).toBe(s.state === "open");
        expect(text.length).toBeGreaterThan(0);
      }
    }
  });
  it("texts", () => {
    expect(hoursStatusText(hoursStatus(hours(), at("12:00")))).toBe("Odprto do 20:00");
    expect(hoursStatusText(hoursStatus(hours(), at("06:00")))).toBe("Zaprto, odpre ob 07:00");
    expect(hoursStatusText(hoursStatus(hours(), at("22:00")))).toBe("Danes zaprto");
    expect(hoursStatusText(hoursStatus(hours(), at("12:00", "2026-12-25")))).toContain("Praznik");
    expect(hoursStatusText(hoursStatus(hours({ specialVerifiedThrough: null }), at("12:00")))).toContain("ni potrjen");
    expect(hoursStatusText(hoursStatus(null, at("12:00")))).toBe("Delovni čas ni znan");
  });
  it("formatRanges", () => {
    expect(formatRanges(null)).toBe("ni podatka");
    expect(formatRanges([])).toBe("zaprto");
    expect(formatRanges([R("07:00", "12:00"), R("14:00", "19:00")])).toBe("07:00–12:00, 14:00–19:00");
  });
});
