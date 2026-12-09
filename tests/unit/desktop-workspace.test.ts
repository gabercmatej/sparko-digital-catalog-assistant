import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_WORKSPACE } from "@/config/desktopWorkspace";
import { dockedQuery, gateQuery, isDesktopWorkspaceEnabled, parseWorkspaceHint, serializeWorkspaceHint, WORKSPACE_COOKIE } from "@/lib/desktopWorkspace";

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

  it("layout cookie: round-trips every panel layout", () => {
    expect(WORKSPACE_COOKIE).toBe("sparko_ws");
    for (const docked of [false, true])
      for (const left of [false, true])
        for (const right of [false, true]) {
          const v = serializeWorkspaceHint({ docked, left, right });
          expect(v).toMatch(/^[01]{3}$/);
          expect(parseWorkspaceHint(v)).toEqual({ docked, left, right });
        }
    expect(parseWorkspaceHint("110")).toEqual({ docked: true, left: true, right: false });
  });

  it.each([undefined, null, "", "1", "1111", "abc", "11x", " 111", "2 1"])("layout cookie: %j renders the phone markup (no hint)", (v) => {
    expect(parseWorkspaceHint(v)).toBeNull();
  });
});
