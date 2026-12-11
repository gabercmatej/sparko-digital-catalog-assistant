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
 * Docked layout (S9 hotfix 2): which of the three columns Domov | Pogovor | Moj katalog are open. Every open column
 * takes an equal share of the width, every collapsed one is a 56 px icon rail; at least one is always open. The bar
 * items are focus presets (one column wide, the other two rails); the logo opens all three.
 */
export type Column = "left" | "center" | "right";
export type OpenColumns = Record<Column, boolean>;

/** "balanced" = every open column shares the width; "expanded" = only Pogovor is open (the wide chat of S8). */
export type WorkspaceMode = "balanced" | "expanded";

/** What the last workspace window looked like: docked panels or overlays, and which docked columns were open. */
export type WorkspaceHint = { docked: boolean } & OpenColumns;

/** Version prefix of the current cookie value ("3" + docked + left + center + right). S9 R1 wrote "2...", S8 "[01]{3}". */
export const WORKSPACE_COOKIE_VERSION = "3";

export const ALL_OPEN: OpenColumns = { left: true, center: true, right: true };

/** Focus presets of the bar items, by href (Domov, Pogovor, Moj katalog). */
export const FOCUS_PRESET: Record<string, OpenColumns> = {
  "/domov": { left: true, center: false, right: false },
  "/": { left: false, center: true, right: false },
  "/moj-katalog": { left: false, center: false, right: true },
};

/** The layout everyone starts from (and every obsolete value is reset to): all three columns open. */
export function defaultWorkspaceHint(docked: boolean): WorkspaceHint {
  return { docked, ...ALL_OPEN };
}

/**
 * Cookie value -> hint; anything else (absent, tampered) -> null, i.e. render the phone markup.
 * An obsolete value (S8 "[01]{3}", S9 R1 "2[01]{3}[be]") still says "this window shows the workspace" (so the server
 * keeps rendering it and there is no layout shift), but its panel layout is dropped: the user gets the default.
 * A value with no open column (never written) is also reset to the default.
 */
export function parseWorkspaceHint(value: string | undefined | null): WorkspaceHint | null {
  if (!value) return null;
  if (/^[01]{3}$/.test(value)) return defaultWorkspaceHint(value[0] === "1");
  if (/^2[01]{3}[be]$/.test(value)) return defaultWorkspaceHint(value[1] === "1");
  const m = /^3([01])([01])([01])([01])$/.exec(value);
  if (!m) return null;
  const docked = m[1] === "1";
  const open = { left: m[2] === "1", center: m[3] === "1", right: m[4] === "1" };
  return open.left || open.center || open.right ? { docked, ...open } : defaultWorkspaceHint(docked);
}

export function serializeWorkspaceHint(h: WorkspaceHint): string {
  const b = (v: boolean) => (v ? 1 : 0);
  return `${WORKSPACE_COOKIE_VERSION}${b(h.docked)}${b(h.left)}${b(h.center)}${b(h.right)}`;
}

/** The derived mode (data-mode on the shell): "expanded" only while Pogovor is the one open column. */
export function workspaceMode(open: OpenColumns): WorkspaceMode {
  return open.center && !open.left && !open.right ? "expanded" : "balanced";
}

/** Routes whose centre column is the chat (in the workspace `/domov` is the chat with Domov open next to it). */
export const isChatRoute = (pathname: string) => pathname === "/" || pathname === "/domov";

/**
 * Which bar item is current (aria-current="page", which also draws the pill).
 * Docked on a chat route: the item whose focus preset is exactly the open layout (none when all three or two are open).
 * Docked on a page (/letak, /moj-katalog, ...) and in overlay mode (1024-1279): the route, as before.
 */
export function navCurrent(href: string, pathname: string, ws: { docked: boolean; open: OpenColumns }): boolean {
  if (ws.docked && isChatRoute(pathname)) {
    const p = FOCUS_PRESET[href];
    return !!p && p.left === ws.open.left && p.center === ws.open.center && p.right === ws.open.right;
  }
  return pathname === href;
}

/**
 * What the logo does. Docked: all three columns open (equal thirds). Overlay window (1024-1279): only the open overlay
 * closes; the remembered docked layout is left alone.
 */
export type LogoRestore = { open: OpenColumns } | { closeOverlay: true };
export function logoRestore(docked: boolean): LogoRestore {
  return docked ? { open: { ...ALL_OPEN } } : { closeOverlay: true };
}
