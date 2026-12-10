import { DESKTOP_WORKSPACE, type DesktopWorkspaceConfig } from "@/config/desktopWorkspace";

/**
 * Runtime of the S8 desktop workspace switch (config: src/config/desktopWorkspace.ts). Server- and client-safe;
 * the React hooks live in src/lib/useDesktopWorkspace.ts.
 *
 * One stable tree (src/components/shell/AppShell.tsx): phones, tablets and the workspace share the same shell element
 * and the same `main#main`; the workspace only adds its bar and side panes next to them, so nothing is re-parented or
 * remounted when the gate is decided. The gate itself (width + fine pointer) is known only in the browser, so:
 * - the browser remembers "this window shows the workspace" (plus its panel layout) in the functional cookie
 *   `sparko_ws`; the (app) layout reads it, and a returning desktop renders the workspace on the server already;
 * - without the cookie (first visit) the server renders the phone markup, and CSS under the gate media query
 *   (AppShell.module.css, `[data-ws-capable]`) already lays it out in the workspace grid; the bar and panes are added
 *   after hydration. Phones and tablets never match the gate, never get the cookie and render exactly as before.
 * The media queries in AppShell.module.css (and every other gated *.module.css) must match these (1024 / 1280 px);
 * tests/unit/desktop-workspace.test.ts checks it.
 */

const OFF = new Set(["off", "0", "false", "no"]);

/** True when the workspace may be used at all: config on and not switched off at build time. */
export function isDesktopWorkspaceEnabled(cfg: DesktopWorkspaceConfig = DESKTOP_WORKSPACE): boolean {
  if (!cfg.enabled) return false;
  return !OFF.has((process.env.NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE ?? "").trim().toLowerCase());
}

/** Width + fine, hovering pointer: mouse/trackpad desktops. Touch-only phones and tablets report hover:none / pointer:coarse. */
export function gateQuery(cfg: DesktopWorkspaceConfig = DESKTOP_WORKSPACE): string {
  return `(min-width: ${cfg.minWidthPx}px) and (hover: hover) and (pointer: fine)`;
}

/** Wide enough to dock both side panels next to the chat; narrower workspace windows open them as overlays. */
export function dockedQuery(cfg: DesktopWorkspaceConfig = DESKTOP_WORKSPACE): string {
  return `(min-width: ${cfg.dockedMinWidthPx}px)`;
}

/** Functional layout cookie (no account data): set only by a window that shows the workspace. */
export const WORKSPACE_COOKIE = "sparko_ws";

/** What the last workspace window looked like: docked panels or overlays, and which docked panels were open. */
export type WorkspaceHint = { docked: boolean; left: boolean; right: boolean };

/** Cookie value -> hint; anything else (absent, tampered) -> null, i.e. render the phone markup. */
export function parseWorkspaceHint(value: string | undefined | null): WorkspaceHint | null {
  if (!value || !/^[01]{3}$/.test(value)) return null;
  return { docked: value[0] === "1", left: value[1] === "1", right: value[2] === "1" };
}

export function serializeWorkspaceHint(h: WorkspaceHint): string {
  return `${h.docked ? 1 : 0}${h.left ? 1 : 0}${h.right ? 1 : 0}`;
}
