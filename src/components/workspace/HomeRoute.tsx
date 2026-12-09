"use client";
import { useWorkspace } from "@/lib/useDesktopWorkspace";
import { HomeView } from "../home/HomeView";

/**
 * `/domov` page body. Phones and tablets show Domov here; the desktop workspace already shows it in its left pane
 * (with the chat in the centre), so the page adds nothing there and Domov is never in the DOM twice.
 */
export function HomeRoute() {
  return useWorkspace().active ? null : <HomeView />;
}
