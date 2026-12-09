import { DESKTOP_WORKSPACE, type DesktopWorkspaceConfig } from "@/config/desktopWorkspace";

/**
 * Runtime of the S8 desktop workspace switch (config: src/config/desktopWorkspace.ts). Server- and client-safe;
 * the React hooks live in src/lib/useDesktopWorkspace.ts.
 *
 * The gate is decided in the browser only (the server cannot know the pointer type), so the server always renders
 * today's mobile shell and the workspace takes over right after hydration. To avoid showing the phone layout first on
 * a desktop, the (app) layout renders a hidden `[data-ws-gate]` marker while the switch is on, and globals.css keeps
 * the page invisible on gate-matching screens until the workspace marks `<html data-ws-live>` (or 4 s pass, if JS
 * never runs). The media queries in globals.css and DesktopWorkspace.module.css must match these (1024 / 1280 px).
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
