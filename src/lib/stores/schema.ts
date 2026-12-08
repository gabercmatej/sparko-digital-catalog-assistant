/**
 * Validated import of SPAR store data (JSON or the CSV template in src/data/stores/templates/).
 * Nothing is "repaired" silently: an invalid row is rejected with a precise error; unknown values stay null.
 * Pure (zod only), usable from scripts and tests.
 */
import { z } from "zod";
import { csvObjects } from "./csv";
import { isInSloveniaBox } from "./geo";
import { isValidRange } from "./hours";
import {
  STORE_FORMATS,
  STORE_SERVICES,
  STORE_SOURCE_KINDS,
  WEEKDAYS,
  type SpecialHours,
  type StoreRecord,
  type TimeRange,
  type WeeklyHours,
} from "./types";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "pričakovan datum YYYY-MM-DD")
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s), "neveljaven datum");

const timeRange = z
  .object({ open: z.string(), close: z.string() })
  .refine((r) => isValidRange(r), "neveljaven časovni razpon (HH:MM–HH:MM, zaprtje po odprtju)");

const dayHours = z.array(timeRange).nullable();
const weekly = z.object(Object.fromEntries(WEEKDAYS.map((d) => [d, dayHours])) as Record<(typeof WEEKDAYS)[number], typeof dayHours>);

const hoursSchema = z.object({
  regular: weekly.nullable(),
  temporary: z.array(z.object({ from: isoDate, to: isoDate, weekly, note: z.string().nullable() })).default([]),
  special: z.array(z.object({ date: isoDate, ranges: z.array(timeRange), note: z.string().nullable() })).default([]),
  specialVerifiedThrough: isoDate.nullable(),
});

export const storeIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "storeId: male črke, številke in vezaji").max(80);

export const storeRecordSchema = z
  .object({
    storeId: storeIdSchema,
    externalId: z.string().min(1).max(40).nullable(),
    name: z.string().trim().min(2).max(120),
    format: z.enum(STORE_FORMATS),
    street: z.string().trim().min(2).max(160),
    postalCode: z.string().regex(/^\d{4}$/, "poštna številka: 4 števke").nullable(),
    city: z.string().trim().min(2).max(80),
    lat: z.number().min(-90).max(90).nullable(),
    lng: z.number().min(-180).max(180).nullable(),
    hours: hoursSchema.nullable(),
    services: z.array(z.enum(STORE_SERVICES)).nullable(),
    officialUrl: z.url({ protocol: /^https$/ }).nullable(),
    source: z.object({ kind: z.enum(STORE_SOURCE_KINDS), ref: z.string().trim().min(3), note: z.string().nullable() }),
    verifiedAt: isoDate,
    active: z.boolean(),
  })
  .superRefine((s, ctx) => {
    if ((s.lat === null) !== (s.lng === null)) ctx.addIssue({ code: "custom", path: ["lat"], message: "lat in lng morata biti oba podana ali oba prazna" });
    if (s.lat !== null && s.lng !== null && !isInSloveniaBox({ lat: s.lat, lng: s.lng }))
      ctx.addIssue({ code: "custom", path: ["lat"], message: "koordinate niso v Sloveniji (zamenjana lat/lng?)" });
    if (s.hours) {
      const seen = new Set<string>();
      for (const sp of s.hours.special) {
        if (seen.has(sp.date)) ctx.addIssue({ code: "custom", path: ["hours", "special"], message: `podvojen posebni datum ${sp.date}` });
        seen.add(sp.date);
      }
      for (const t of s.hours.temporary)
        if (t.from > t.to) ctx.addIssue({ code: "custom", path: ["hours", "temporary"], message: "začasni urnik: from > to" });
    }
  });

export type ImportIssue = { row: number | null; storeId: string | null; field: string; message: string };
export type ImportResult = { records: StoreRecord[]; errors: ImportIssue[] };

export type ImportOptions = { today?: string };

/** Validates already-structured records (JSON import). Row numbers are 1-based array positions. */
export function validateStoreRecords(input: unknown, opts: ImportOptions = {}): ImportResult {
  const errors: ImportIssue[] = [];
  if (!Array.isArray(input)) return { records: [], errors: [{ row: null, storeId: null, field: "(root)", message: "pričakovan seznam trgovin" }] };
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const records: StoreRecord[] = [];
  const ids = new Set<string>();
  input.forEach((raw, i) => {
    const row = i + 1;
    const r = storeRecordSchema.safeParse(raw);
    const sid = typeof (raw as { storeId?: unknown })?.storeId === "string" ? (raw as { storeId: string }).storeId : null;
    if (!r.success) {
      for (const iss of r.error.issues) errors.push({ row, storeId: sid, field: iss.path.join(".") || "(zapis)", message: iss.message });
      return;
    }
    if (ids.has(r.data.storeId)) {
      errors.push({ row, storeId: sid, field: "storeId", message: "podvojen storeId" });
      return;
    }
    if (r.data.verifiedAt > today) {
      errors.push({ row, storeId: sid, field: "verifiedAt", message: "datum preverjanja je v prihodnosti" });
      return;
    }
    ids.add(r.data.storeId);
    records.push(r.data as StoreRecord);
  });
  return { records, errors };
}

/* ------------------------------------------------------------------ CSV template ------------------------------------------------------------------ */

export const STORE_CSV_COLUMNS = [
  "store_id",
  "external_id",
  "name",
  "format",
  "street",
  "postal_code",
  "city",
  "lat",
  "lng",
  ...WEEKDAYS.map((d) => `hours_${d}`),
  "special_verified_through",
  "services",
  "official_url",
  "source_kind",
  "source_ref",
  "source_note",
  "verified_at",
  "active",
] as const;

export const SPECIAL_HOURS_CSV_COLUMNS = ["store_id", "date", "hours", "note"] as const;

class CellError extends Error {}

const blank = (s: string | undefined) => s === undefined || s.trim() === "";

/** "07:00-20:00", "07:00-12:00,14:00-19:00", "zaprto"; "" -> null (unknown). */
export function parseDayCell(cell: string | undefined): TimeRange[] | null {
  if (blank(cell)) return null;
  const v = cell!.trim().toLowerCase();
  if (v === "zaprto" || v === "closed") return [];
  return v.split(/\s*[,|]\s*/).map((part) => {
    const m = /^(\d{1,2}[:.]\d{2})\s*[-–]\s*(\d{1,2}[:.]\d{2})$/.exec(part);
    if (!m) throw new CellError(`neveljaven zapis ure "${part}"`);
    const norm = (t: string) => t.replace(".", ":").padStart(5, "0");
    return { open: norm(m[1]), close: norm(m[2]) };
  });
}

function num(cell: string | undefined): number | null {
  if (blank(cell)) return null;
  const n = Number(cell!.trim().replace(",", "."));
  if (!Number.isFinite(n)) throw new CellError(`ni število: "${cell}"`);
  return n;
}

const str = (cell: string | undefined) => (blank(cell) ? null : cell!.trim());

function bool(cell: string | undefined): boolean {
  const v = (cell ?? "").trim().toLowerCase();
  if (["da", "1", "true", "yes"].includes(v)) return true;
  if (["ne", "0", "false", "no"].includes(v)) return false;
  throw new CellError(`active mora biti da/ne, ne "${cell ?? ""}"`);
}

/** Parses the store CSV (+ optional special-hours CSV) into records, then validates them like JSON. */
export function importStoresCsv(storesCsv: string, specialHoursCsv?: string, opts: ImportOptions = {}): ImportResult {
  const errors: ImportIssue[] = [];
  const { header, rows } = csvObjects(storesCsv);
  const missing = STORE_CSV_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) return { records: [], errors: [{ row: 1, storeId: null, field: "(glava)", message: `manjkajo stolpci: ${missing.join(", ")}` }] };

  const special = new Map<string, SpecialHours[]>();
  if (specialHoursCsv) {
    const sp = csvObjects(specialHoursCsv);
    const spMissing = SPECIAL_HOURS_CSV_COLUMNS.filter((c) => !sp.header.includes(c));
    if (spMissing.length) errors.push({ row: 1, storeId: null, field: "posebni urniki (glava)", message: `manjkajo stolpci: ${spMissing.join(", ")}` });
    else
      for (const r of sp.rows) {
        try {
          const ranges = parseDayCell(r.values.hours);
          if (ranges === null) throw new CellError("prazen delovni čas; za zaprto vpišite 'zaprto'");
          const list = special.get(r.values.store_id) ?? [];
          list.push({ date: r.values.date, ranges, note: str(r.values.note) });
          special.set(r.values.store_id, list);
        } catch (e) {
          errors.push({ row: r.line, storeId: r.values.store_id || null, field: "posebni urniki.hours", message: (e as Error).message });
        }
      }
  }

  const candidates: { line: number; rec: unknown }[] = [];
  for (const { line, values: v } of rows) {
    try {
      const days = Object.fromEntries(WEEKDAYS.map((d) => [d, parseDayCell(v[`hours_${d}`])])) as WeeklyHours;
      const anyDay = WEEKDAYS.some((d) => days[d] !== null);
      const sp = special.get(v.store_id) ?? [];
      const svt = str(v.special_verified_through);
      const hours = anyDay || sp.length || svt ? { regular: anyDay ? days : null, temporary: [], special: sp, specialVerifiedThrough: svt } : null;
      candidates.push({
        line,
        rec: {
          storeId: v.store_id,
          externalId: str(v.external_id),
          name: v.name,
          format: v.format.toUpperCase().replace(/\s+/g, "_"),
          street: v.street,
          postalCode: str(v.postal_code),
          city: v.city,
          lat: num(v.lat),
          lng: num(v.lng),
          hours,
          services: blank(v.services) ? null : v.services.split(/\s*\|\s*/).filter(Boolean),
          officialUrl: str(v.official_url),
          source: { kind: v.source_kind, ref: v.source_ref, note: str(v.source_note) },
          verifiedAt: v.verified_at,
          active: bool(v.active),
        },
      });
    } catch (e) {
      errors.push({ row: line, storeId: v.store_id || null, field: "(celica)", message: (e as Error).message });
    }
  }

  const validated = validateStoreRecords(
    candidates.map((c) => c.rec),
    opts,
  );
  for (const e of validated.errors) errors.push({ ...e, row: e.row ? candidates[e.row - 1].line : null });
  const known = new Set(validated.records.map((r) => r.storeId));
  for (const id of special.keys())
    if (!known.has(id) && !candidates.some((c) => (c.rec as { storeId: string }).storeId === id))
      errors.push({ row: null, storeId: id, field: "posebni urniki.store_id", message: "posebni urnik za neznano trgovino" });
  return { records: validated.records, errors };
}
