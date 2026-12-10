// Writes .next/sparko-build.json right after `next build`. Since S7 there is only one kind of build: no date is inlined
// in the client bundle (the test clock is the server-only SPARKO_TEST_NOW, set at `next start`). The marker stays for
// tools that check it (evals/browser/run.ts expects kind "real"). Never fails the build (it also runs on Vercel).
import fs from "node:fs";
import path from "node:path";
import { datasetMarker } from "./dataset-marker.mjs";

try {
  const out = path.join(process.cwd(), ".next", "sparko-build.json");
  fs.writeFileSync(out, JSON.stringify({ kind: "real", demoDate: null, builtAt: new Date().toISOString(), ...datasetMarker(process.cwd()) }, null, 2) + "\n");
  console.log("build-marker: single build (dates come from the server clock)");
} catch (err) {
  console.warn(`build-marker: not written (${err instanceof Error ? err.message : "unknown"})`);
}
