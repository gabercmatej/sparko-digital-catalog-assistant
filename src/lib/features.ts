/**
 * Feature flags for the simulated ("demo") parts of SPARko. Client-safe.
 *
 * Every flag is a NEXT_PUBLIC_ env var, so Next inlines it at BUILD time: change it in the hosting env and
 * redeploy. Each var is read with its literal name (required for the inlining) inside a function, so tests can
 * override it with vi.stubEnv.
 *
 * | Env var                              | Default   | Effect                                                         |
 * |--------------------------------------|-----------|----------------------------------------------------------------|
 * | NEXT_PUBLIC_SPARKO_DEMO_FORECAST     | off       | Simulated "next week" price forecasts, labelled "Demo".        |
 * | NEXT_PUBLIC_SPARKO_DEMO_STORES       | off       | Simulated nearest-store card, labelled "Demo".                 |
 * | NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP    | off       | Simulated in-store aisle map, labelled "Demo".                 |
 *
 * S7 (R4 criterion 13): a demo feature is ON only for the values "on", "1", "true", "yes" (any case); unset or
 * anything else keeps it OFF, so simulated data never ships by default. ON never means "presented as fact": every
 * simulated surface carries the Demo badge / text.
 * The former NEXT_PUBLIC_SPARKO_DEMO_DATE is removed: the test clock is the server-only SPARKO_TEST_NOW (src/lib/clock.ts).
 */

const ON = new Set(["on", "1", "true", "yes"]);

function enabled(raw: string | undefined): boolean {
  return ON.has((raw ?? "").trim().toLowerCase());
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
