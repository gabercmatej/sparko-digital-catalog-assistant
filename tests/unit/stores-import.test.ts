import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { csvObjects, parseCsv } from "@/lib/stores/csv";
import { importStoresCsv, parseDayCell, validateStoreRecords } from "@/lib/stores/schema";

const TEMPLATE = readFileSync(path.join(process.cwd(), "src/data/stores/templates/stores-template.csv"), "utf8").replace(/^\uFEFF/, "");
const HEADER = TEMPLATE.split(/\r?\n/)[0].trim();
const COLS = HEADER.split(";");
const OPTS = { today: "2026-12-08" };

const DEFAULTS: Record<string, string> = {
  store_id: "test-a",
  external_id: "",
  name: "Test trgovina",
  format: "INTERSPAR",
  street: "Testna ulica 1",
  postal_code: "1000",
  city: "Ljubljana",
  lat: "46.05",
  lng: "14.5",
  hours_mon: "07:00-20:00",
  hours_tue: "07:00-20:00",
  hours_wed: "07:00-20:00",
  hours_thu: "07:00-20:00",
  hours_fri: "07:00-20:00",
  hours_sat: "08:00-18:00",
  hours_sun: "zaprto",
  special_verified_through: "2026-12-31",
  services: "parking|atm",
  official_url: "https://example.com/test",
  source_kind: "spar-website",
  source_ref: "https://www.spar.si/test",
  source_note: "",
  verified_at: "2026-12-01",
  active: "da",
};
const row = (over: Record<string, string> = {}) => COLS.map((c) => ({ ...DEFAULTS, ...over })[c] ?? "").join(";");
const csv = (...rows: string[]) => [HEADER, ...rows].join("\r\n") + "\r\n";
const SPECIAL_HEADER = "store_id;date;hours;note";

describe("parseCsv", () => {
  it("parses plain comma CSV", () => {
    expect(parseCsv("a,b,c\n1,2,3")).toEqual([["a", "b", "c"], ["1", "2", "3"]]);
  });
  it("handles quotes, embedded delimiters, escaped quotes and newlines in fields", () => {
    expect(parseCsv('a,b\n"x,y","say ""hi"""\n"multi\nline",z')).toEqual([["a", "b"], ["x,y", 'say "hi"'], ["multi\nline", "z"]]);
  });
  it("detects semicolon vs comma from the header", () => {
    expect(parseCsv("a;b;c\n1,5;2;3")).toEqual([["a", "b", "c"], ["1,5", "2", "3"]]);
    expect(parseCsv("a,b,c\n1;5,2,3")).toEqual([["a", "b", "c"], ["1;5", "2", "3"]]);
  });
  it("handles CRLF, BOM and blank lines", () => {
    expect(parseCsv("\uFEFFa,b\r\n1,2\r\n\r\n   ,  \r\n3,4\r\n")).toEqual([["a", "b"], ["1", "2"], ["3", "4"]]);
  });
  it("empty input", () => {
    expect(parseCsv("")).toEqual([]);
    expect(csvObjects("")).toEqual({ header: [], rows: [] });
  });
  it("csvObjects lowercases headers and numbers lines from 2", () => {
    const o = csvObjects("Store_ID; Name\nx;y\n\nz;w");
    expect(o.header).toEqual(["store_id", "name"]);
    expect(o.rows.map((r) => r.line)).toEqual([2, 3]);
    expect(o.rows[0].values).toEqual({ store_id: "x", name: "y" });
  });
});

describe("parseDayCell", () => {
  it("parses cells", () => {
    expect(parseDayCell("")).toBeNull();
    expect(parseDayCell(undefined)).toBeNull();
    expect(parseDayCell("zaprto")).toEqual([]);
    expect(parseDayCell("ZAPRTO")).toEqual([]);
    expect(parseDayCell("7:00-20:00")).toEqual([{ open: "07:00", close: "20:00" }]);
    expect(parseDayCell("07.00 – 12.00, 14:00-19:00")).toEqual([
      { open: "07:00", close: "12:00" },
      { open: "14:00", close: "19:00" },
    ]);
  });
  it("throws on garbage", () => {
    expect(() => parseDayCell("7-20")).toThrow();
  });
});

describe("importStoresCsv", () => {
  it("template header matches expected columns", () => {
    expect(COLS).toContain("store_id");
    expect(COLS).toHaveLength(Object.keys(DEFAULTS).length);
  });
  it("accepts a valid row", () => {
    const r = importStoresCsv(csv(row()), undefined, OPTS);
    expect(r.errors).toEqual([]);
    expect(r.records).toHaveLength(1);
    const s = r.records[0];
    expect(s).toMatchObject({ storeId: "test-a", externalId: null, format: "INTERSPAR", lat: 46.05, lng: 14.5, services: ["parking", "atm"], active: true, postalCode: "1000" });
    expect(s.hours?.regular?.sun).toEqual([]);
    expect(s.hours?.regular?.mon).toEqual([{ open: "07:00", close: "20:00" }]);
    expect(s.hours?.specialVerifiedThrough).toBe("2026-12-31");
    expect(s.source.note).toBeNull();
  });
  it("normalises 'SPAR City' and decimal commas; blank day -> null; blank coordinates -> null", () => {
    const r = importStoresCsv(csv(row({ format: "SPAR City", lat: "46,05", hours_wed: "" }), row({ store_id: "test-b", lat: "", lng: "", services: "" })), undefined, OPTS);
    expect(r.errors).toEqual([]);
    expect(r.records[0].format).toBe("SPAR_CITY");
    expect(r.records[0].lat).toBe(46.05);
    expect(r.records[0].hours?.regular?.wed).toBeNull();
    expect(r.records[1]).toMatchObject({ lat: null, lng: null, services: null });
  });
  it("no hours at all -> hours null", () => {
    const blankDays = Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [`hours_${d}`, ""]));
    const r = importStoresCsv(csv(row({ ...blankDays, special_verified_through: "" })), undefined, OPTS);
    expect(r.errors).toEqual([]);
    expect(r.records[0].hours).toBeNull();
  });
  it("reports missing columns", () => {
    const bad = HEADER.replace(";lng", "") + "\n";
    const r = importStoresCsv(bad, undefined, OPTS);
    expect(r.records).toEqual([]);
    expect(r.errors[0].message).toContain("lng");
    expect(r.errors[0].row).toBe(1);
  });
  it("rejects bad format, bad postal code, swapped lat/lng, single coordinate with line numbers", () => {
    const r = importStoresCsv(
      csv(
        row({ store_id: "test-a", format: "MEGA" }),
        row({ store_id: "test-b", postal_code: "100" }),
        row({ store_id: "test-c", lat: "14.5", lng: "46.05" }),
        row({ store_id: "test-d", lng: "" }),
        row({ store_id: "test-e" }),
      ),
      undefined,
      OPTS,
    );
    expect(r.records.map((x) => x.storeId)).toEqual(["test-e"]);
    const byId = (id: string) => r.errors.filter((e) => e.storeId === id);
    expect(byId("test-a")[0].row).toBe(2);
    expect(byId("test-b")[0]).toMatchObject({ row: 3, field: "postalCode" });
    expect(byId("test-c")[0]).toMatchObject({ row: 4 });
    expect(byId("test-c")[0].message).toContain("Sloveniji");
    expect(byId("test-d")[0].row).toBe(5);
  });
  it("rejects bad hours cell and bad active value with CSV line numbers", () => {
    const r = importStoresCsv(csv(row({ store_id: "test-a" }), row({ store_id: "test-b", hours_mon: "7-20" }), row({ store_id: "test-c", active: "maybe" }), row({ store_id: "test-d", lat: "abc" })), undefined, OPTS);
    expect(r.records.map((x) => x.storeId)).toEqual(["test-a"]);
    expect(r.errors.map((e) => [e.row, e.storeId])).toEqual([[3, "test-b"], [4, "test-c"], [5, "test-d"]]);
    expect(r.errors[0].message).toContain("7-20");
    expect(r.errors[1].message).toContain("da/ne");
  });
  it("active accepts ne -> false", () => {
    expect(importStoresCsv(csv(row({ active: "ne" })), undefined, OPTS).records[0].active).toBe(false);
  });
  it("rejects invalid close-before-open range", () => {
    const r = importStoresCsv(csv(row({ hours_mon: "20:00-07:00" })), undefined, OPTS);
    expect(r.records).toEqual([]);
    expect(r.errors[0].row).toBe(2);
  });
  it("rejects verifiedAt in the future (and allows today)", () => {
    const fut = importStoresCsv(csv(row({ verified_at: "2026-12-09" })), undefined, OPTS);
    expect(fut.records).toEqual([]);
    expect(fut.errors[0]).toMatchObject({ field: "verifiedAt", row: 2 });
    expect(importStoresCsv(csv(row({ verified_at: "2026-12-08" })), undefined, OPTS).errors).toEqual([]);
  });
  it("rejects invalid dates", () => {
    expect(importStoresCsv(csv(row({ verified_at: "2026-02-30" })), undefined, OPTS).errors).toHaveLength(1);
  });
  it("rejects duplicate store_id on the later line", () => {
    const r = importStoresCsv(csv(row(), row()), undefined, OPTS);
    expect(r.records).toHaveLength(1);
    expect(r.errors).toEqual([{ row: 3, storeId: "test-a", field: "storeId", message: "podvojen storeId" }]);
  });
  it("rejects non-https official URL and bad source kind", () => {
    expect(importStoresCsv(csv(row({ official_url: "http://example.com" })), undefined, OPTS).errors).toHaveLength(1);
    expect(importStoresCsv(csv(row({ source_kind: "blog" })), undefined, OPTS).errors).toHaveLength(1);
  });

  describe("special hours CSV", () => {
    it("attaches by store_id", () => {
      const sp = `${SPECIAL_HEADER}\ntest-a;2026-12-25;zaprto;božič\ntest-a;2026-12-31;07:00-14:00;\n`;
      const r = importStoresCsv(csv(row()), sp, OPTS);
      expect(r.errors).toEqual([]);
      expect(r.records[0].hours?.special).toEqual([
        { date: "2026-12-25", ranges: [], note: "božič" },
        { date: "2026-12-31", ranges: [{ open: "07:00", close: "14:00" }], note: null },
      ]);
    });
    it("reports special hours for an unknown store", () => {
      const r = importStoresCsv(csv(row()), `${SPECIAL_HEADER}\ntest-zzz;2026-12-25;zaprto;\n`, OPTS);
      expect(r.errors).toEqual([expect.objectContaining({ storeId: "test-zzz", field: "posebni urniki.store_id", row: null })]);
      expect(r.records).toHaveLength(1);
    });
    it("rejects a duplicate special date", () => {
      const r = importStoresCsv(csv(row()), `${SPECIAL_HEADER}\ntest-a;2026-12-25;zaprto;\ntest-a;2026-12-25;08:00-12:00;\n`, OPTS);
      expect(r.records).toEqual([]);
      expect(r.errors[0].message).toContain("podvojen posebni datum");
      expect(r.errors[0].row).toBe(2);
    });
    it("rejects empty hours cell and bad header", () => {
      const r1 = importStoresCsv(csv(row()), `${SPECIAL_HEADER}\ntest-a;2026-12-25;;\n`, OPTS);
      expect(r1.errors[0]).toMatchObject({ row: 2, storeId: "test-a" });
      const r2 = importStoresCsv(csv(row()), "store_id;date\n", OPTS);
      expect(r2.errors[0].message).toContain("hours");
    });
  });
});

describe("validateStoreRecords", () => {
  it("non-array input", () => {
    for (const bad of [null, undefined, {}, "x", 5]) {
      const r = validateStoreRecords(bad);
      expect(r.records).toEqual([]);
      expect(r.errors).toEqual([expect.objectContaining({ row: null, field: "(root)" })]);
    }
  });
  it("empty array is fine; garbage element is reported with 1-based row", () => {
    expect(validateStoreRecords([])).toEqual({ records: [], errors: [] });
    const r = validateStoreRecords([null, 5], OPTS);
    expect(r.errors.map((e) => e.row)).toContain(1);
    expect(r.errors.map((e) => e.row)).toContain(2);
  });
});
