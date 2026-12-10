/**
 * S8 desktop workspace (Lead 1). Single source of truth for the three-column desktop composition
 * (Domov | SPARko Chat | Moj katalog); the runtime lives in src/lib/desktopWorkspace.ts.
 *
 * While `enabled`, a window that matches `gateQuery` (wide AND a fine, hovering pointer: mouse/trackpad desktops)
 * gets the workspace after hydration. Everything else (phones, tablets, touch-only screens, narrow windows, zoomed
 * windows narrower than `minWidthPx` CSS px) keeps today's mobile shell, unchanged.
 *
 * TURN OFF: set `enabled: false` here (or NEXT_PUBLIC_SPARKO_DESKTOP_WORKSPACE=off at build time) and redeploy;
 * every device then gets today's shell again (the phone layout centred on desktop), byte-for-byte as before S8.
 */
export type DesktopWorkspaceConfig = {
  enabled: boolean;
  /** Below this CSS width the workspace never shows. */
  minWidthPx: number;
  /** At or above this CSS width both side panels dock next to the chat; below it they open as overlays. */
  dockedMinWidthPx: number;
};

// Also written literally in the CSS media queries (AppShell.module.css, DesktopWorkspace.module.css and the other gated *.module.css); tests/unit/desktop-workspace.test.ts checks they match.
export const DESKTOP_WORKSPACE: DesktopWorkspaceConfig = {
  enabled: true,
  minWidthPx: 1024,
  dockedMinWidthPx: 1280,
};
