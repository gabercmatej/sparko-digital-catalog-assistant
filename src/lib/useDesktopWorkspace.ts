"use client";
import { createContext, useContext, useSyncExternalStore } from "react";
import { dockedQuery, gateQuery, isDesktopWorkspaceEnabled } from "./desktopWorkspace";

function mediaStore(query: string) {
  return {
    subscribe(cb: () => void) {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    get: () => window.matchMedia(query).matches,
  };
}

const gate = mediaStore(gateQuery());
const docked = mediaStore(dockedQuery());
const noSubscribe = () => () => {};
const no = () => false;

/**
 * True when this window shows the desktop workspace. On the server and during hydration it is the layout cookie's
 * hint (`serverHint`, false without the cookie), so a returning desktop hydrates the same tree the server rendered;
 * right after hydration it follows the real media gate. Always false while the switch is off.
 */
export function useDesktopWorkspace(serverHint = false): boolean {
  const enabled = isDesktopWorkspaceEnabled();
  const hint = enabled && serverHint;
  return useSyncExternalStore(enabled ? gate.subscribe : noSubscribe, enabled ? gate.get : no, () => hint);
}

/** True when the side panels dock next to the chat (wide window); false = they open as overlays over the chat. */
export function useDockedPanels(serverHint = false): boolean {
  return useSyncExternalStore(docked.subscribe, docked.get, () => serverHint);
}

/**
 * Workspace state for components below the shell: `active` is the same value the shell renders with (hint-based on
 * the server, so pages can leave out what the side panes already show); `host()` returns the shell element while the
 * workspace is shown, else null. Dialogs inside a side pane portal into it: the panes are size containers (a
 * containing block for fixed elements), and the dialog belongs over the whole window. `host` is a stable getter, read
 * when a dialog opens, so the context value only changes with `active`: a context change while a streamed Suspense
 * boundary is still hydrating makes React drop the server HTML and render that boundary again on the client.
 * `docked` (S9) is true only while the workspace is shown with docked side panels (>= 1280 px; hint-based on the server
 * like `active`); `revealChat` (S9 hotfix) opens a collapsed Pogovor column (a no-op elsewhere); the overlay mode (1024-1279 px) keeps the S8 rendering, so S9-only extras (carousel arrows) gate on it.
 */
export const WorkspaceContext = createContext<{ active: boolean; docked: boolean; host: () => HTMLElement | null; revealChat: () => void }>({
  active: false,
  docked: false,
  host: () => null,
  revealChat: () => {},
});
export const useWorkspace = () => useContext(WorkspaceContext);
