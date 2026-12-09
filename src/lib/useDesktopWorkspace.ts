"use client";
import { useSyncExternalStore } from "react";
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

/** True when this window shows the desktop workspace. Always false on the server, during hydration and while switched off. */
export function useDesktopWorkspace(): boolean {
  const enabled = isDesktopWorkspaceEnabled();
  return useSyncExternalStore(enabled ? gate.subscribe : noSubscribe, enabled ? gate.get : no, no);
}

/** True when the side panels dock next to the chat (wide window); false = they open as overlays over the chat. */
export function useDockedPanels(): boolean {
  return useSyncExternalStore(docked.subscribe, docked.get, no);
}
