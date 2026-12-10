// S9 A3-01 (Lead 3): resolved feature-flag values for the build marker and the release gate.
// Pure, dependency-free, no TypeScript: scripts/e2e/build-marker.mjs runs on Vercel right after `next build`.
// Records ONLY flag names and the effective boolean (never a raw env value, never a secret).
// The resolution rules mirror the app (tests/unit/s9-release-flags.test.ts checks the parity):
//   src/lib/personalization/flag.ts, src/lib/features.ts           ON only for on|1|true|yes (any case, trimmed)
//   src/lib/assistant/v2/core/flag.ts                               "core" only for exactly core (any case, trimmed)
//   src/lib/desktopWorkspace.ts, src/lib/catalogRetention.ts        config `enabled` AND env not off|0|false|no
import fs from "node:fs";
import path from "node:path";

const ON = new Set(["on", "1", "true", "yes"]);
const OFF = new Set(["off", "0", "false", "no"]);
const norm = (v) => (v ?? "").trim().toLowerCase();

/**
 * policy: "forbidden" = a release build with it ON fails; "expected-off" = ON warns; "expected-on" = OFF warns.
 * kind: "build" = NEXT_PUBLIC (inlined at build); "server" = read at runtime, the build env value is only indicative.
 */
export const FLAG_SPECS = [
  { key: "personalization", env: "NEXT_PUBLIC_SPARKO_PERSONALIZATION", rule: "on", policy: "forbidden", kind: "build" },
  { key: "chatPipelineCore", env: "CHAT_V2_PIPELINE", rule: "core", policy: "forbidden", kind: "server" },
  { key: "demoForecast", env: "NEXT_PUBLIC_SPARKO_DEMO_FORECAST", rule: "on", policy: "forbidden", kind: "build" },
  { key: "demoStores", env: "NEXT_PUBLIC_SPARKO_DEMO_STORES", rule: "on", policy: "forbidden", kind: "build" },
  { key: "demoStoreMap", env: "NEXT_PUBLIC_SPARKO_DEMO_STORE_MAP", rule: "on", policy: "forbidden", kind: "build" },
  { key: "storeFinder", env: "NEXT_PUBLIC_SPARKO_STORE_FINDER", rule: "on", policy: "expected-off", kind: "build" },
  { key: "desktopWorkspace", env: "NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE", rule: "config-not-off", config: "src/config/desktopWorkspace.ts", policy: "expected-on", kind: "build" },
  { key: "catalogRetention", env: "NEXT_PUBLIC_SPARKO_CATALOG_RETENTION", rule: "config-not-off", config: "src/config/catalogRetention.ts", policy: "expected-on", kind: "build" },
];

/** `enabled: true|false` of a src/config/*.ts object literal; null when it cannot be read. */
export function configEnabled(source) {
  const m = /^\s*enabled:\s*(true|false)\s*,/m.exec(source ?? "");
  return m ? m[1] === "true" : null;
}

/** Effective booleans, keyed by FLAG_SPECS key. `readConfig(relPath)` returns the config source text (or throws). */
export function resolveFlags(env = process.env, readConfig = (rel) => fs.readFileSync(path.join(process.cwd(), rel), "utf8")) {
  const out = {};
  for (const s of FLAG_SPECS) {
    const raw = norm(env[s.env]);
    if (s.rule === "on") out[s.key] = ON.has(raw);
    else if (s.rule === "core") out[s.key] = raw === "core";
    else {
      let cfg = null;
      try { cfg = configEnabled(readConfig(s.config)); } catch { cfg = null; }
      // An unreadable config is recorded as null (unknown), never guessed.
      out[s.key] = cfg === null ? null : cfg && !OFF.has(raw);
    }
  }
  return out;
}

/** The `flags` block written into .next/sparko-build.json: names + effective booleans only. */
export function buildMarkerFlags(env = process.env, readConfig) {
  const values = resolveFlags(env, readConfig);
  return {
    schema: 1,
    values,
    envNames: Object.fromEntries(FLAG_SPECS.map((s) => [s.key, s.env])),
    note: "effective booleans at build time; server flags (chatPipelineCore) are re-read at runtime from the host env",
  };
}

/**
 * Release verdict for a set of resolved flags. `source` labels the details ("build marker", "process env").
 * Returns { status: PASS|WARN|FAIL, details: string[] }. Unknown (null/missing) forbidden flags FAIL.
 */
export function evaluateFlags(values, source) {
  const details = [];
  let status = "PASS";
  const bump = (s) => { if (s === "FAIL" || (s === "WARN" && status === "PASS")) status = s; };
  for (const s of FLAG_SPECS) {
    const v = values ? values[s.key] : undefined;
    const shown = v === true ? "ON" : v === false ? "off" : "unknown";
    if (s.policy === "forbidden") {
      if (v !== false) { bump("FAIL"); details.push(`FAIL ${source}: ${s.key} (${s.env}) is ${shown}; a release build must have it off`); }
      else details.push(`ok   ${source}: ${s.key} (${s.env}) off`);
    } else if (s.policy === "expected-off") {
      if (v !== false) { bump("WARN"); details.push(`WARN ${source}: ${s.key} (${s.env}) is ${shown}; production default is off`); }
      else details.push(`ok   ${source}: ${s.key} (${s.env}) off`);
    } else {
      if (v !== true) { bump("WARN"); details.push(`WARN ${source}: ${s.key} (${s.env}) is ${shown}; production default is on`); }
      else details.push(`ok   ${source}: ${s.key} (${s.env}) on`);
    }
  }
  return { status, details };
}

/**
 * Release check of a parsed build marker (null when missing) plus the env the gate runs in.
 * markerStale: the marker was written before the current .next/BUILD_ID (a build that skipped build-marker.mjs).
 */
export function checkReleaseFlags({ marker, markerStale = false, env = process.env, readConfig } = {}) {
  const details = [];
  let status = "PASS";
  const merge = (r) => { details.push(...r.details); if (r.status === "FAIL" || (r.status === "WARN" && status === "PASS")) status = r.status; };
  if (!marker) {
    status = "FAIL";
    details.push("FAIL no readable .next/sparko-build.json: build with `npm run build` (it writes the marker) before releasing");
  } else if (!marker.flags || typeof marker.flags.values !== "object" || marker.flags.values === null) {
    status = "FAIL";
    details.push("FAIL build marker has no flags record (built before S9 A3-01 or without build-marker.mjs): rebuild with `npm run build`");
  } else {
    if (markerStale) { status = "FAIL"; details.push("FAIL build marker is older than .next/BUILD_ID: its flag values may not describe this build; rebuild with `npm run build`"); }
    merge(evaluateFlags(marker.flags.values, "build marker"));
  }
  // The env this gate runs in: a forbidden flag set here would be inlined by the next build from this shell.
  const local = evaluateFlags(resolveFlags(env, readConfig), "process env");
  const problems = local.details.filter((d) => !d.startsWith("ok"));
  merge({ status: local.status, details: problems.length ? problems : ["ok   process env: no forbidden or unexpected flag value"] });
  return { status, details };
}
