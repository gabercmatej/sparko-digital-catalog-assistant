import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_WORKSPACE } from "@/config/desktopWorkspace";
import {
  defaultWorkspaceHint,
  dockedQuery,
  FOCUS_PRESET,
  gateQuery,
  isDesktopWorkspaceEnabled,
  logoRestore,
  navCurrent,
  parseWorkspaceHint,
  serializeWorkspaceHint,
  WORKSPACE_COOKIE,
  WORKSPACE_COOKIE_VERSION,
  workspaceMode,
} from "@/lib/desktopWorkspace";

describe("S8 desktop workspace switch", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is on by default (config enabled, env unset)", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE", "");
    expect(DESKTOP_WORKSPACE.enabled).toBe(true);
    expect(isDesktopWorkspaceEnabled()).toBe(true);
  });

  it.each(["off", "OFF", " 0 ", "false", "no"])("the build env %j turns it off", (v) => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE", v);
    expect(isDesktopWorkspaceEnabled()).toBe(false);
  });

  it.each(["on", "1", "anything"])("other env values (%j) leave it on", (v) => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE", v);
    expect(isDesktopWorkspaceEnabled()).toBe(true);
  });

  it("the config kill switch wins over the env", () => {
    vi.stubEnv("NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE", "on");
    expect(isDesktopWorkspaceEnabled({ ...DESKTOP_WORKSPACE, enabled: false })).toBe(false);
  });

  it("gates on width plus a hovering fine pointer (touch tablets stay on the phone layout)", () => {
    expect(gateQuery()).toBe("(min-width: 1024px) and (hover: hover) and (pointer: fine)");
    expect(dockedQuery()).toBe("(min-width: 1280px)");
    expect(gateQuery({ ...DESKTOP_WORKSPACE, minWidthPx: 1100 })).toContain("(min-width: 1100px)");
  });

  it("layout cookie (S9 hotfix v3): round-trips every open-columns layout", () => {
    expect(WORKSPACE_COOKIE).toBe("sparko_ws");
    expect(WORKSPACE_COOKIE_VERSION).toBe("3");
    for (const docked of [false, true])
      for (const left of [false, true])
        for (const center of [false, true])
          for (const right of [false, true]) {
            if (!left && !center && !right) continue;
            const v = serializeWorkspaceHint({ docked, left, center, right });
            expect(v).toMatch(/^3[01]{4}$/);
            expect(parseWorkspaceHint(v)).toEqual({ docked, left, center, right });
          }
    expect(serializeWorkspaceHint({ docked: true, left: true, center: false, right: false })).toBe("31100");
    expect(parseWorkspaceHint("31010")).toEqual({ docked: true, left: false, center: true, right: false });
  });

  it("all three columns closed is not a layout: the default (all open)", () => {
    expect(parseWorkspaceHint("31000")).toEqual(defaultWorkspaceHint(true));
  });

  it("the default layout has all three columns open", () => {
    expect(defaultWorkspaceHint(true)).toEqual({ docked: true, left: true, center: true, right: true });
    expect(defaultWorkspaceHint(false)).toEqual({ docked: false, left: true, center: true, right: true });
  });

  it.each([
    ["2110e", true],
    ["2001b", false],
  ] as const)("layout cookie: S9 v2 value %j -> default (docked kept)", (v, docked) => {
    expect(parseWorkspaceHint(v)).toEqual(defaultWorkspaceHint(docked));
  });

  // An S8 value still marks a workspace window (server keeps rendering the workspace: no layout shift), but its old
  // panel layout is obsolete: the user gets the balanced default with both panels open.
  it.each([
    ["111", true],
    ["100", true],
    ["110", true],
    ["001", false],
    ["000", false],
  ] as const)("layout cookie: obsolete S8 value %j -> balanced default (docked kept)", (v, docked) => {
    expect(parseWorkspaceHint(v)).toEqual(defaultWorkspaceHint(docked));
  });

  it.each([undefined, null, "", "1", "1111", "abc", "11x", " 111", "2 1", "2111", "2111x", "3111b", "2111bb", " 2111b", "2111E", "21x1b", "3111", "311111", "3111x", "31121"])(
    "layout cookie: %j renders the phone markup (no hint)",
    (v) => {
      expect(parseWorkspaceHint(v)).toBeNull();
    },
  );
});

/**
 * The breakpoints are written twice: in the config (read by the JS gate, src/lib/desktopWorkspace.ts) and literally in the
 * CSS media queries (CSS cannot import them). If they drift, the JS shell and the CSS layout disagree at some widths.
 */
describe("S8 desktop workspace: CSS breakpoints match the config", () => {
  const SRC = fileURLToPath(new URL("../../src", import.meta.url));
  const cssFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? cssFiles(join(dir, e.name)) : e.name.endsWith(".css") ? [join(dir, e.name)] : []));
  // Every media query that targets the workspace: a min-width together with the fine, hovering pointer of the gate.
  // (Width-less hover queries, e.g. CatalogCarousel's `(hover: hover) and (pointer: fine)`, are not breakpoints.)
  const gated = cssFiles(SRC).flatMap((f) =>
    [...readFileSync(f, "utf8").matchAll(/@media([^{]*)\{/g)]
      .map((m) => m[1].replace(/\s+/g, " ").trim())
      .filter((q) => /min-width/.test(q) && (/\(hover: hover\)/.test(q) || /\(pointer: fine\)/.test(q)))
      .map((q) => ({ file: relative(SRC, f).replace(/\\/g, "/"), q, min: Number(/\(min-width: (\d+)px\)/.exec(q)?.[1]) })),
  );
  /** Not a gate or docked breakpoint: the wide reading-column tier of the docked layout (AppShell.module.css). */
  const WIDE_READING_COLUMN_PX = 1800;

  it("finds the gated media queries (the scan itself works)", () => {
    expect(gated.length).toBeGreaterThanOrEqual(8);
    expect(gated.map((g) => g.file)).toEqual(expect.arrayContaining(["components/shell/AppShell.module.css", "components/workspace/DesktopWorkspace.module.css"]));
  });

  it("every gate or docked media query uses minWidthPx / dockedMinWidthPx", () => {
    for (const g of gated) {
      expect(g.q, `${g.file}: ${g.q}`).toMatch(/^\(min-width: \d+px\) and \(hover: hover\) and \(pointer: fine\)/);
      if (g.file === "components/shell/AppShell.module.css" && g.min === WIDE_READING_COLUMN_PX) continue;
      expect([DESKTOP_WORKSPACE.minWidthPx, DESKTOP_WORKSPACE.dockedMinWidthPx], `${g.file}: ${g.q}`).toContain(g.min);
    }
    expect(WIDE_READING_COLUMN_PX).toBeGreaterThan(DESKTOP_WORKSPACE.dockedMinWidthPx);
  });

  it("the gate query in CSS is exactly gateQuery(), and AppShell has the docked tier at dockedMinWidthPx", () => {
    for (const file of ["components/shell/AppShell.module.css", "components/workspace/DesktopWorkspace.module.css"]) {
      expect(gated.filter((g) => g.file === file).map((g) => g.q), file).toContain(gateQuery());
    }
    for (const g of gated.filter((g) => g.min === DESKTOP_WORKSPACE.minWidthPx)) expect(g.q.startsWith(gateQuery()), `${g.file}: ${g.q}`).toBe(true);
    expect(gated.filter((g) => g.file === "components/shell/AppShell.module.css").map((g) => g.min)).toContain(DESKTOP_WORKSPACE.dockedMinWidthPx);
    expect(dockedQuery()).toBe(`(min-width: ${DESKTOP_WORKSPACE.dockedMinWidthPx}px)`);
  });
});

describe("S9 hotfix bar: the current item is the focus preset that matches the layout", () => {
  const ws = (left: boolean, center: boolean, right: boolean) => ({ docked: true, open: { left, center, right } });
  it("all open (logo layout): no item is current", () => {
    for (const p of ["/", "/domov"]) for (const href of ["/domov", "/", "/moj-katalog"]) expect(navCurrent(href, p, ws(true, true, true))).toBe(false);
  });
  it("each preset marks exactly its own item", () => {
    expect(FOCUS_PRESET["/domov"]).toEqual({ left: true, center: false, right: false });
    expect(FOCUS_PRESET["/"]).toEqual({ left: false, center: true, right: false });
    expect(FOCUS_PRESET["/moj-katalog"]).toEqual({ left: false, center: false, right: true });
    for (const [href, o] of Object.entries(FOCUS_PRESET))
      for (const other of Object.keys(FOCUS_PRESET)) expect(navCurrent(other, href === "/domov" ? "/domov" : "/", { docked: true, open: o })).toBe(other === href);
  });
  it("a manual mix (two open) marks nothing", () => {
    expect(["/domov", "/", "/moj-katalog"].some((h) => navCurrent(h, "/", ws(true, true, false)))).toBe(false);
  });
  it("page routes and the overlay window follow the route", () => {
    expect(navCurrent("/moj-katalog", "/moj-katalog", ws(false, true, false))).toBe(true);
    expect(navCurrent("/", "/", { docked: false, open: { left: true, center: true, right: true } })).toBe(true);
    expect(navCurrent("/domov", "/domov", { docked: false, open: { left: true, center: true, right: true } })).toBe(true);
  });
  it("the derived mode is expanded only while Pogovor alone is open", () => {
    expect(workspaceMode({ left: false, center: true, right: false })).toBe("expanded");
    expect(workspaceMode({ left: true, center: true, right: true })).toBe("balanced");
    expect(workspaceMode({ left: true, center: false, right: false })).toBe("balanced");
  });
});

describe("S9 A1-04: the logo restores the balanced layout only when docked", () => {
  it("docked: thirds, all three columns open", () => {
    expect(logoRestore(true)).toEqual({ open: { left: true, center: true, right: true } });
  });
  it("overlay (1024-1279): only closes the overlay, never touches the remembered columns", () => {
    const r = logoRestore(false);
    expect(r).toEqual({ closeOverlay: true });
    expect("open" in r).toBe(false);
  });
  it("the bar handler goes through logoRestore (no unconditional setMode)", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/components/workspace/DesktopWorkspace.tsx", import.meta.url)), "utf8");
    const body = /const restoreBalanced = \(\) => \{([\s\S]*?)\r?\n {2}\};/.exec(src)?.[1] ?? "";
    expect(body).toContain("logoRestore(docked)");
    expect(body).not.toContain('setMode("balanced")');
  });
});
