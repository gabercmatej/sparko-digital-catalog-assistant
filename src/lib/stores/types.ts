/**
 * Store repository contract (CONTRACTS C3, owned by Lead 4).
 *
 * Truthfulness rules baked into the shape:
 *  - every field that may be unknown is nullable; `null` always means "not verified", never "none";
 *  - every record carries its source and verification date;
 *  - the repository is NOT presented as SPAR's complete directory (see StoreCoverage).
 * Pure types: safe for server and client code.
 */

export const STORE_FORMATS = ["SPAR", "INTERSPAR", "SPAR_CITY", "SPAR_PARTNER", "DESPAR"] as const;
export type StoreFormat = (typeof STORE_FORMATS)[number];

export const STORE_FORMAT_LABEL: Record<StoreFormat, string> = {
  SPAR: "SPAR",
  INTERSPAR: "INTERSPAR",
  SPAR_CITY: "SPAR City",
  SPAR_PARTNER: "SPAR Partner",
  DESPAR: "DESPAR",
};

/** Closed vocabulary so filters stay meaningful; SPAR can extend it through the import template. */
export const STORE_SERVICES = [
  "parking",
  "bakery",
  "fish_counter",
  "deli_counter",
  "ev_charging",
  "atm",
  "click_and_collect",
  "restaurant",
  "accessible_entrance",
] as const;
export type StoreService = (typeof STORE_SERVICES)[number];

export const STORE_SERVICE_LABEL: Record<StoreService, string> = {
  parking: "Parkirišče",
  bakery: "Pekarna",
  fish_counter: "Ribarnica",
  deli_counter: "Postrežni pult",
  ev_charging: "Polnilnica za električna vozila",
  atm: "Bankomat",
  click_and_collect: "Prevzem naročil",
  restaurant: "Restavracija",
  accessible_entrance: "Dostop brez ovir",
};

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** "HH:MM" 24 h local Europe/Ljubljana time; close may be "24:00". Overnight ranges are not modelled. */
export type TimeRange = { open: string; close: string };

/** Per weekday: `[]` = closed that day, `null` = unknown. */
export type WeeklyHours = Record<Weekday, TimeRange[] | null>;

/** A dated exception (holiday, closure, shortened day). `ranges: []` = closed all day. */
export type SpecialHours = { date: string; ranges: TimeRange[]; note: string | null };

/** A temporary schedule replacing the regular one between two dates (inclusive), e.g. renovation. */
export type TemporaryHours = { from: string; to: string; weekly: WeeklyHours; note: string | null };

export type StoreHours = {
  regular: WeeklyHours | null;
  temporary: TemporaryHours[];
  special: SpecialHours[];
  /**
   * Last date (inclusive) for which the `special` list is known to be COMPLETE. On any later date (or when null)
   * the app must not claim "open now" from the regular hours alone.
   */
  specialVerifiedThrough: string | null;
};

export const STORE_SOURCE_KINDS = ["spar-dataset", "spar-website", "spar-catalog-pdf", "spar-confirmed"] as const;
export type StoreSourceKind = (typeof STORE_SOURCE_KINDS)[number];

export type StoreSource = {
  kind: StoreSourceKind;
  /** URL or repository path of the exact document the record was checked against. */
  ref: string;
  /** What exactly the source confirms (e.g. "naslov; brez koordinat in delovnega časa"). */
  note: string | null;
};

export type StoreRecord = {
  /** Stable app ID (lowercase slug). Never reused for another store. */
  storeId: string;
  /** SPAR's own store number, when SPAR provides it. */
  externalId: string | null;
  name: string;
  format: StoreFormat;
  street: string;
  postalCode: string | null;
  city: string;
  /** WGS84. Both null when not verified: such a store can be chosen manually but is not distance-ranked. */
  lat: number | null;
  lng: number | null;
  hours: StoreHours | null;
  /** null = services unknown (NOT "no services"). */
  services: StoreService[] | null;
  officialUrl: string | null;
  source: StoreSource;
  /** YYYY-MM-DD the record was last checked against `source`. */
  verifiedAt: string;
  active: boolean;
};

export type GeoPoint = { lat: number; lng: number };

export type StoreCoverage = {
  /** True only when SPAR delivered an authorized complete directory. */
  complete: boolean;
  /** Short Slovenian disclosure shown wherever stores are listed. */
  disclosure: string;
  officialLocatorUrl: string;
  total: number;
  withCoordinates: number;
  withHours: number;
  datasetVersion: string;
};
