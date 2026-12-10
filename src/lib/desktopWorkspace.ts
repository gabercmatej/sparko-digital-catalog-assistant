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

/**
 * Docked layout of the centre column: "balanced" (S9 default: Domov | Pogovor | Moj katalog in three equal columns) or
 * "expanded" (chosen with the Pogovor nav item: the wide-chat grid of S8, side panels still docked next to it).
 */
export type WorkspaceMode = "balanced" | "expanded";

/** What the last workspace window looked like: docked panels or overlays, which docked panels were open, and the mode. */
export type WorkspaceHint = { docked: boolean; left: boolean; right: boolean; mode: WorkspaceMode };

/** Version prefix of the current cookie value ("2" + docked + left + right + b|e). S8 wrote bare "[01]{3}" values. */
export const WORKSPACE_COOKIE_VERSION = "2";

/** The layout everyone starts from (and every obsolete S8 value is reset to): both panels open, balanced columns. */
export function defaultWorkspaceHint(docked: boolean): WorkspaceHint {
  return { docked, left: true, right: true, mode: "balanced" };
}

/**
 * Cookie value -> hint; anything else (absent, tampered) -> null, i.e. render the phone markup.
 * An obsolete S8 value ("[01]{3}") still says "this window shows the workspace" (so the server keeps rendering it and
 * there is no layout shift), but its panel layout is dropped: the user gets the balanced default.
 */
export function parseWorkspaceHint(value: string | undefined | null): WorkspaceHint | null {
  if (!value) return null;
  if (/^[01]{3}$/.test(value)) return defaultWorkspaceHint(value[0] === "1");
  const m = /^2([01])([01])([01])([be])$/.exec(value);
  if (!m) return null;
  return { docked: m[1] === "1", left: m[2] === "1", right: m[3] === "1", mode: m[4] === "e" ? "expanded" : "balanced" };
}

export function serializeWorkspaceHint(h: WorkspaceHint): string {
  return `${WORKSPACE_COOKIE_VERSION}${h.docked ? 1 : 0}${h.left ? 1 : 0}${h.right ? 1 : 0}${h.mode === "expanded" ? "e" : "b"}`;
}

/**
 * S9: which bar item is current (aria-current="page", which also draws the pill). Domov and Moj katalog follow the
 * route. "Pogovor" marks the layout mode on the docked workspace: active only in the expanded mode; in the balanced
 * three-column mode no item is current on "/". In overlay mode (1024-1279) the chat is the whole centre, so "/" keeps
 * Pogovor current as before.
 */
export function navCurrent(href: string, pathname: string, ws: { docked: boolean; mode: WorkspaceMode }): boolean {
  if (pathname !== href) return false;
  return href !== "/" || !ws.docked || ws.mode === "expanded";
}

/**
 * S9 A1-04: what the logo does. Docked: back to balanced thirds with both panels open. Overlay window (1024-1279):
 * only the open overlay closes; the remembered docked mode is left alone (the mode only exists while docked).
 */
export type LogoRestore = { mode: "balanced"; open: { left: true; right: true } } | { closeOverlay: true };
export function logoRestore(docked: boolean): LogoRestore {
  return docked ? { mode: "balanced", open: { left: true, right: true } } : { closeOverlay: true };
}
