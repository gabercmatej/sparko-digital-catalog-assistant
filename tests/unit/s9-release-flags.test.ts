/**
 * S9 A3-01 (Lead 3): the build marker records the effective feature-flag booleans, and the release gate fails a build
 * with personalization, Chat V2 Core or a demo flag ON. Pure functions plus one real run of build-marker.mjs in a temp
 * directory. No network, no store, no model.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as flagsModule from "../../scripts/release/flags.mjs";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import { isDemoFeatureEnabled, isStoreFinderEnabled } from "@/lib/features";
import { chatPipeline } from "@/lib/assistant/v2/core/flag";
import { isDesktopWorkspaceEnabled } from "@/lib/desktopWorkspace";
import { DESKTOP_WORKSPACE } from "@/config/desktopWorkspace";
import { CATALOG_RETENTION } from "@/config/catalogRetention";

type Env = Record<string, string | undefined>;
type Values = Record<string, boolean | null>;
type Verdict = { status: "PASS" | "WARN" | "FAIL"; details: string[] };
/** flags.mjs is untyped JS; this is its public surface as the gate uses it. */
const {
  FLAG_SPECS, buildMarkerFlags, checkReleaseFlags, configEnabled, evaluateFlags, resolveFlags,
} = flagsModule as unknown as {
  FLAG_SPECS: { key: string; env: string }[];
  configEnabled: (source: string) => boolean | null;
  resolveFlags: (env: Env, readConfig?: (rel: string) => string) => Values;
  buildMarkerFlags: (env: Env, readConfig?: (rel: string) => string) => { schema: number; values: Values; envNames: Record<string, string> };
  evaluateFlags: (values: Values, source: string) => Verdict;
  checkReleaseFlags: (o: { marker: unknown; markerStale?: boolean; env?: Env; readConfig?: (rel: string) => string }) => Verdict;
};

const ROOT = path.resolve(__dirname, "../..");
const readConfig = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const FLAG_ENVS = FLAG_SPECS.map((s) => s.env);
/** An env with none of the flag variables (the default production config). */
const cleanEnv = (): Record<string, string | undefined> => {
  const e: Record<string, string | undefined> = { ...process.env };
  for (const n of FLAG_ENVS) delete e[n];
  return e;
};
const allOff = () => resolveFlags(cleanEnv(), readConfig);
const marker = (values: Record<string, boolean | null>) => ({ kind: "real", demoDate: null, builtAt: "x", flags: { schema: 1, values } });

afterEach(() => vi.unstubAllEnvs());

describe("resolveFlags mirrors the app's flag readers", () => {
  const RAW = [undefined, "", "on", "ON", " on ", "1", "true", "yes", "Yes", "off", "0", "false", "no", "core", "Core ", "enabled", "y"];

  it("build flags: personalization, demo flags and store finder", () => {
    for (const raw of RAW) {
      const env = { ...cleanEnv() };
      for (const n of FLAG_ENVS) if (raw !== undefined) env[n] = raw;
      for (const n of FLAG_ENVS) {
        if (raw === undefined) vi.stubEnv(n, ""); else vi.stubEnv(n, raw);
      }
      const r = resolveFlags(env, readConfig);
      expect(r.personalization, `personalization ${raw}`).toBe(isPersonalizationAvailable());
      expect(r.demoForecast, `forecast ${raw}`).toBe(isDemoFeatureEnabled("forecast"));
      expect(r.demoStores, `stores ${raw}`).toBe(isDemoFeatureEnabled("stores"));
      expect(r.demoStoreMap, `storeMap ${raw}`).toBe(isDemoFeatureEnabled("storeMap"));
      expect(r.storeFinder, `storeFinder ${raw}`).toBe(isStoreFinderEnabled());
      expect(r.chatPipelineCore, `core ${raw}`).toBe(chatPipeline({ CHAT_V2_PIPELINE: raw }) === "core");
      expect(r.desktopWorkspace, `workspace ${raw}`).toBe(isDesktopWorkspaceEnabled());
      vi.unstubAllEnvs();
    }
  });

  it("config-backed flags read the real src/config values", () => {
    expect(configEnabled(readConfig("src/config/desktopWorkspace.ts"))).toBe(DESKTOP_WORKSPACE.enabled);
    expect(configEnabled(readConfig("src/config/catalogRetention.ts"))).toBe(CATALOG_RETENTION.enabled);
    expect(configEnabled("export const X = { enabled: false, a: 1 };".replace("{ ", "{\n  ").replace(", a", ",\n  a"))).toBe(false);
    expect(configEnabled("no field here")).toBeNull();
    // Retention: on per config unless the env switches it off (src/lib/catalogRetention.ts envOff()).
    expect(resolveFlags({ NEXT_PUBLIC_SPARKO_CATALOG_RETENTION: "off" }, readConfig).catalogRetention).toBe(false);
    expect(resolveFlags({}, readConfig).catalogRetention).toBe(CATALOG_RETENTION.enabled);
  });

  it("an unreadable config is unknown (null), never guessed", () => {
    const r = resolveFlags({}, () => { throw new Error("missing"); });
    expect(r.desktopWorkspace).toBeNull();
    expect(r.catalogRetention).toBeNull();
  });

  it("the default config resolves to the expected production values", () => {
    expect(allOff()).toEqual({
      personalization: false, chatPipelineCore: false, demoForecast: false, demoStores: false, demoStoreMap: false,
      storeFinder: false, desktopWorkspace: true, catalogRetention: true,
    });
  });
});

describe("build marker flags record", () => {
  it("holds names and booleans only, never the raw env value", () => {
    const rec = buildMarkerFlags({ ...cleanEnv(), NEXT_PUBLIC_SPARKO_PERSONALIZATION: " YES-raw-marker " , CHAT_V2_PIPELINE: "Core" }, readConfig);
    const text = JSON.stringify(rec);
    expect(text).not.toContain("raw-marker");
    expect(text).not.toContain("YES-raw");
    for (const v of Object.values(rec.values)) expect(v === true || v === false || v === null).toBe(true);
    expect(rec.values.chatPipelineCore).toBe(true);
    expect(rec.envNames.personalization).toBe("NEXT_PUBLIC_SPARKO_PERSONALIZATION");
  });

  function runMarker(extraEnv: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-marker-"));
    fs.mkdirSync(path.join(dir, ".next"));
    fs.mkdirSync(path.join(dir, "src", "config"), { recursive: true });
    for (const f of ["desktopWorkspace.ts", "catalogRetention.ts"]) fs.copyFileSync(path.join(ROOT, "src/config", f), path.join(dir, "src/config", f));
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/e2e/build-marker.mjs")], {
      cwd: dir, encoding: "utf8", env: { ...cleanEnv(), ...extraEnv } as unknown as NodeJS.ProcessEnv,
    });
    expect(r.status).toBe(0);
    const m = JSON.parse(fs.readFileSync(path.join(dir, ".next", "sparko-build.json"), "utf8"));
    fs.rmSync(dir, { recursive: true, force: true });
    return m;
  }

  it("build-marker.mjs writes the flags next to kind/demoDate/builtAt (default config: all forbidden flags off)", () => {
    const m = runMarker({});
    expect(m.kind).toBe("real");
    expect(m.demoDate).toBeNull();
    expect(typeof m.builtAt).toBe("string");
    expect(m.flags.values).toEqual(allOff());
    expect(checkReleaseFlags({ marker: m, env: cleanEnv(), readConfig }).status).toBe("PASS");
  });

  it("build-marker.mjs records personalization ON when built with the flag set, and the gate fails it", () => {
    const m = runMarker({ NEXT_PUBLIC_SPARKO_PERSONALIZATION: "on" });
    expect(m.flags.values.personalization).toBe(true);
    const r = checkReleaseFlags({ marker: m, env: cleanEnv(), readConfig });
    expect(r.status).toBe("FAIL");
    expect(r.details.join("\n")).toContain("FAIL build marker: personalization");
  });
});

describe("release gate verdict (checkReleaseFlags)", () => {
  const env = () => cleanEnv();

  it("all forbidden flags off passes", () => {
    const r = checkReleaseFlags({ marker: marker(allOff()), env: env(), readConfig });
    expect(r.status).toBe("PASS");
  });

  it.each(["personalization", "chatPipelineCore", "demoForecast", "demoStores", "demoStoreMap"])("%s ON in the marker fails", (key) => {
    const r = checkReleaseFlags({ marker: marker({ ...allOff(), [key]: true }), env: env(), readConfig });
    expect(r.status).toBe("FAIL");
    expect(r.details.filter((d) => d.startsWith("FAIL"))).toHaveLength(1);
  });

  it("a forbidden flag missing from the marker (unknown) fails", () => {
    const v: Record<string, boolean | null> = { ...allOff() };
    delete v.personalization;
    expect(checkReleaseFlags({ marker: marker(v), env: env(), readConfig }).status).toBe("FAIL");
    expect(checkReleaseFlags({ marker: marker({ ...allOff(), chatPipelineCore: null }), env: env(), readConfig }).status).toBe("FAIL");
  });

  it("no marker, a marker without flags, or a stale marker fails", () => {
    expect(checkReleaseFlags({ marker: null, env: env(), readConfig }).status).toBe("FAIL");
    expect(checkReleaseFlags({ marker: { kind: "real", demoDate: null, builtAt: "x" }, env: env(), readConfig }).status).toBe("FAIL");
    expect(checkReleaseFlags({ marker: marker(allOff()), markerStale: true, env: env(), readConfig }).status).toBe("FAIL");
  });

  it("a forbidden flag ON in the gate's own env fails even with a clean marker", () => {
    const r1 = checkReleaseFlags({ marker: marker(allOff()), env: { ...env(), NEXT_PUBLIC_SPARKO_PERSONALIZATION: "on" }, readConfig });
    expect(r1.status).toBe("FAIL");
    expect(r1.details.join("\n")).toContain("FAIL process env: personalization");
    expect(checkReleaseFlags({ marker: marker(allOff()), env: { ...env(), CHAT_V2_PIPELINE: "core" }, readConfig }).status).toBe("FAIL");
    // "legacy" or a typo is the legacy pipeline, not Core.
    expect(checkReleaseFlags({ marker: marker(allOff()), env: { ...env(), CHAT_V2_PIPELINE: "legacy" }, readConfig }).status).toBe("PASS");
  });

  it("store finder ON, or workspace / retention OFF, only warn", () => {
    expect(evaluateFlags({ ...allOff(), storeFinder: true }, "m").status).toBe("WARN");
    expect(evaluateFlags({ ...allOff(), desktopWorkspace: false }, "m").status).toBe("WARN");
    expect(evaluateFlags({ ...allOff(), catalogRetention: false }, "m").status).toBe("WARN");
  });
});
