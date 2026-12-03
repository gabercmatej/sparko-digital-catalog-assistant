/**
 * Feature flags for the simulated ("demo") parts of SPARko. Client-safe.
 *
 * Every flag is a NEXT_PUBLIC_ env var, so Next inlines it at BUILD time: change it in the hosting env and
 * redeploy. Each var is read with its literal name (required for the inlining) inside a function, so tests can
 * override it with vi.stubEnv.
 *
 * | Env var                              | Default   | Effect                                                         |
 * |--------------------------------------|-----------|----------------------------------------------------------------|
 * | NEXT_PUBLIC_SPARKO_DEMO_FORECAST     | on        | Simulated "next week" price forecasts, labelled "Demo".        |
 * | NEXT_PUBLIC_SPARKO_DEMO_STORES       | on        | Simulated nearest-store card, labelled "Demo".                 |
 * | NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP    | on        | Simulated in-store aisle map, labelled "Demo".                 |
 * | NEXT_PUBLIC_SPARKO_DEMO_DATE         | (unset)   | YYYY-MM-DD: pin "today" for a demo; shows a "Demo datum" label.|
 *
 * A demo feature is OFF for the values "off", "0", "false", "no" (any case); anything else, including unset,
 * keeps it ON. ON never means "presented as fact": every simulated surface carries the Demo badge / text.
 */

const OFF = new Set(["off", "0", "false", "no"]);

function enabled(raw: string | undefined): boolean {
  return !OFF.has((raw ?? "").trim().toLowerCase());
}

export type DemoFeature = "forecast" | "stores" | "storeMap";

export function isDemoFeatureEnabled(feature: DemoFeature): boolean {
  switch (feature) {
    case "forecast":
      return enabled(process.env.NEXT_PUBLIC_SPARKO_DEMO_FORECAST);
    case "stores":
      return enabled(process.env.NEXT_PUBLIC_SPARKO_DEMO_STORES);
    case "storeMap":
      return enabled(process.env.NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP);
  }
}

/** Visible label shown next to every simulated surface. */
export const DEMO_LABEL = "Demo";

/** Valid real calendar date YYYY-MM-DD, else null. */
function validIsoDate(raw: string | undefined): string | null {
  const v = (raw ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? v : null;
}

/**
 * Explicit demo reference date (NEXT_PUBLIC_SPARKO_DEMO_DATE), or null = use the real Europe/Ljubljana date.
 * Unset by default (also in production). When set, the UI shows a visible "Demo datum" label.
 */
export function demoReferenceDate(): string | null {
  return validIsoDate(process.env.NEXT_PUBLIC_SPARKO_DEMO_DATE);
}

/** "Demo datum: 28. 10. 2026" when a demo date is active, else null. */
export function demoDateLabel(): string | null {
  const d = demoReferenceDate();
  if (!d) return null;
  const [y, m, day] = d.split("-").map(Number);
  return `Demo datum: ${day}. ${m}. ${y}`;
}
