// Writes .next/sparko-build.json right after `next build`. Since S7 there is only one kind of build: no date is inlined
// in the client bundle (the test clock is the server-only SPARKO_TEST_NOW, set at `next start`). The marker stays for
// tools that check it (evals/browser/run.ts expects kind "real"). Never fails the build (it also runs on Vercel).
import fs from "node:fs";
import path from "node:path";
import { datasetMarker } from "./dataset-marker.mjs";

try {
  const out = path.join(process.cwd(), ".next", "sparko-build.json");
  const marker = { kind: "real", demoDate: null, builtAt: new Date().toISOString(), ...datasetMarker(process.cwd()) };

  // S9 A3-01 (Lead 3): resolved feature flags (names + effective booleans only, never raw env values).
  // release:check fails a build whose marker records personalization, Core or a demo flag ON.
  try {
    const { buildMarkerFlags } = await import("../release/flags.mjs");
    marker.flags = buildMarkerFlags(process.env);
  } catch (err) {
    console.warn(`build-marker: flags not recorded (${err instanceof Error ? err.message : "unknown"})`);
  }

  fs.writeFileSync(out, JSON.stringify(marker, null, 2) + "\n");
  console.log("build-marker: single build (dates come from the server clock)");
  if (marker.flags) {
    const on = Object.entries(marker.flags.values).filter(([, v]) => v === true).map(([k]) => k);
    console.log(`build-marker: flags on: ${on.length ? on.join(", ") : "none"}`);
  }
} catch (err) {
  console.warn(`build-marker: not written (${err instanceof Error ? err.message : "unknown"})`);
}
