"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { browserDayMoved } from "@/lib/clock";
import { ljubljanaDay } from "@/lib/offerPhase";
import { hydrate, onForeignSession, recheckSession } from "@/lib/store/store";
import { ServerDayProvider } from "@/lib/useReferenceDay";
import { Sidebar } from "../sidebar/Sidebar";
import { BottomNav } from "./BottomNav";
import { Header } from "./Header";
import { Toasts } from "./Toasts";
import { StorageWarning } from "./StorageWarning";
import { PersonalizationTracker } from "../personalization/PersonalizationTracker";
import { ChatView } from "../chat/ChatView";
import { HomeView } from "../home/HomeView";
import { SavedCount, WorkspaceBar, WorkspaceCenterRail, WorkspacePane, WorkspaceScrim, WorkspaceSkipLink, homeHostClass, useWorkspacePanels } from "../workspace/DesktopWorkspace";
import { RecommendationsSlot } from "../workspace/RecommendationsSlot";
import { SavedPanel } from "../workspace/SavedPanel";
import { WorkspaceContext, useDesktopWorkspace, useDockedPanels } from "@/lib/useDesktopWorkspace";
import { isDesktopWorkspaceEnabled, type WorkspaceHint } from "@/lib/desktopWorkspace";
import styles from "./AppShell.module.css";

type ShellCtx = {
  sidebarOpen: boolean;
  openSidebar: () => void;
  closeSidebar: () => void;
  /** True while the on-screen keyboard is likely open (visual viewport shrunk). */
  keyboardOpen: boolean;
};

const noHost = () => null;

const Ctx = createContext<ShellCtx>({ sidebarOpen: false, openSidebar: () => {}, closeSidebar: () => {}, keyboardOpen: false });
export const useShell = () => useContext(Ctx);

/**
 * Persistent shell: header (menu · Sparko logo · new chat; Moj katalog brings its own), page area, bottom nav.
 * Lives in the root layout so state survives navigation between Domov / Sparko / Moj katalog / letak.
 *
 * S8 desktop workspace (wide window + mouse/trackpad, src/lib/desktopWorkspace.ts): the SAME tree gets the workspace
 * bar instead of header + bottom nav and the Domov / Moj katalog panes next to `main#main`; the chat is rendered here
 * (not by the `/` page) so it is never remounted when the composition changes. CSS under the gate media query
 * (AppShell.module.css) places the parts in the grid, also before hydration. Phones and tablets render as before.
 */
export function AppShell({
  children,
  isAdmin = false,
  storageScope,
  today,
  clockLabel = null,
  wsHint = null,
}: {
  children: React.ReactNode;
  isAdmin?: boolean;
  /** Opaque per-account localStorage scope from the server (src/lib/storageScope.ts). */
  storageScope: string;
  /** S7 clock: the server's "today" (clock.serverToday) for this request; the browser never decides validity itself. */
  today: string;
  /** "Testni datum: …" while the server test clock is set (never in production), else null. */
  clockLabel?: string | null;
  /** S8: the layout cookie's record of the last workspace window (null: none, render the phone composition). */
  wsHint?: WorkspaceHint | null;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const pathname = usePathname() ?? "/";
  // Moj katalog renders its own page header (menu · title · actions) instead of the logo header.
  const ownsHeader = pathname === "/moj-katalog";
  // S8: wide window + mouse/trackpad gets the three-column desktop workspace (the cookie hint on the server and during
  // hydration; always false on phones and tablets and when the kill switch is off).
  const wsCapable = isDesktopWorkspaceEnabled();
  const desktop = useDesktopWorkspace(wsHint !== null);
  const docked = useDockedPanels(wsHint?.docked ?? false);
  const ws = useWorkspacePanels({ desktop, docked, hint: wsHint, pathname });
  // The chat lives in the shell: on `/` everywhere, and on `/domov` in the workspace (Domov is then its left pane).
  const chatHere = pathname === "/" || (desktop && pathname === "/domov");
  // The shell element is read through a stable getter (not state): setting state from the ref would change the context
  // value right after hydration, and React then re-renders still-streaming Suspense boundaries on the client.
  const shellRef = useRef<HTMLDivElement>(null);
  const getHost = useCallback(() => shellRef.current, []);
  const wsDocked = desktop && docked;
  const revealChat = ws.revealChat;
  const wsValue = useMemo(
    () => ({ active: desktop, docked: wsDocked, host: desktop ? getHost : noHost, revealChat }),
    [desktop, wsDocked, getHost, revealChat],
  );

  // Per-account state: a different account (scope) drops the previous account's in-memory state first.
  useEffect(() => {
    hydrate(storageScope);
  }, [storageScope]);

  // Another tab logged out or signed in as a different account: this tab's state is already dropped by the store;
  // reload so the server shows the login page or the new account (never the previous account's data).
  useEffect(() => {
    const off = onForeignSession(() => window.location.replace("/"));
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (recheckSession()) return;
      fetch("/api/auth/session", { cache: "no-store" })
        .then((r) => r.json() as Promise<{ authenticated?: boolean }>)
        .then((s) => {
          if (s.authenticated === false) window.location.replace("/prijava");
        })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      off();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);

  // A tab left open over midnight still holds yesterday's server day. When the browser's own calendar day moves (checked
  // when the tab becomes visible and once a minute), ask the server for the layout again: it hands down the new "today".
  // The browser clock is only the trigger; it never decides validity itself.
  const router = useRouter();
  const seenBrowserDay = useRef<string | null>(null);
  useEffect(() => {
    seenBrowserDay.current = ljubljanaDay(new Date());
    const check = () => {
      if (document.visibilityState !== "visible" || !seenBrowserDay.current) return;
      const moved = browserDayMoved(seenBrowserDay.current);
      if (!moved) return;
      seenBrowserDay.current = moved;
      router.refresh();
    };
    document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 60_000);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, [router]);

  // A page restored from the back/forward cache (e.g. Back after Odjava) skips the server, so re-check the session.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      fetch("/api/auth/session", { cache: "no-store" })
        .then((r) => r.json() as Promise<{ authenticated?: boolean }>)
        .then((s) => {
          if (!s.authenticated) window.location.replace("/prijava");
        })
        .catch(() => {});
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Track the visual viewport: detect the on-screen keyboard (iOS overlays it; Android with
  // interactive-widget=resizes-content shrinks innerHeight too, so compare against the tallest
  // unzoomed height seen at this width). Only while the iOS keyboard is open does the shell get an
  // explicit height; otherwise CSS (position: fixed; inset: 0) sizes it to the visible area.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let baseline = 0;
    let baseWidth = window.innerWidth;
    let raf = 0;
    const isTyping = () => {
      const a = document.activeElement;
      if (!(a instanceof HTMLElement)) return false;
      if (a.isContentEditable || a.tagName === "TEXTAREA") return true;
      return a instanceof HTMLInputElement && !/^(button|checkbox|radio|range|submit|reset|file|color)$/.test(a.type);
    };
    const apply = () => {
      raf = 0;
      if (window.innerWidth !== baseWidth) {
        baseWidth = window.innerWidth;
        baseline = 0;
      }
      const zoomed = vv.scale > 1.01;
      if (!zoomed) baseline = Math.max(baseline, vv.height);
      const kb = !zoomed && isTyping() && baseline - vv.height > 140;
      setKeyboardOpen(kb);
      if (kb) {
        // iOS pans the layout viewport when focusing inputs; keep the shell pinned.
        if (vv.offsetTop > 0) window.scrollTo(0, 0);
        root.style.setProperty("--app-h", `${Math.floor(vv.height)}px`);
        root.style.setProperty("--app-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
      } else {
        root.style.removeProperty("--app-h");
        root.style.removeProperty("--app-top");
      }
    };
    const update = () => {
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const resetBaseline = () => {
      baseline = 0;
      update();
    };
    apply();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    window.addEventListener("focusin", update);
    window.addEventListener("focusout", update);
    document.addEventListener("fullscreenchange", resetBaseline);
    return () => {
      cancelAnimationFrame(raf);
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      window.removeEventListener("focusin", update);
      window.removeEventListener("focusout", update);
      document.removeEventListener("fullscreenchange", resetBaseline);
      root.style.removeProperty("--app-h");
      root.style.removeProperty("--app-top");
    };
  }, []);

  const openSidebar = useCallback(() => setSidebarOpen(true), []);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const value = useMemo(() => ({ sidebarOpen, openSidebar, closeSidebar, keyboardOpen }), [sidebarOpen, openSidebar, closeSidebar, keyboardOpen]);

  return (
    <ServerDayProvider day={today} label={clockLabel}>
    <Ctx.Provider value={value}>
    <WorkspaceContext.Provider value={wsValue}>
      <div
        ref={shellRef}
        className={styles.shell}
        data-keyboard={keyboardOpen || undefined}
        data-ws-capable={wsCapable || undefined}
        data-ws={desktop ? (docked ? "docked" : "overlay") : undefined}
        data-left={desktop ? ws.state("left") : undefined}
        data-right={desktop ? ws.state("right") : wsCapable && !ws.hasRight ? "none" : undefined}
        data-center={desktop && !ws.centerOpen ? "rail" : undefined}
        data-mode={desktop ? ws.mode : undefined}
        data-chat-route={(wsCapable && (pathname === "/" || (desktop && pathname === "/domov"))) || undefined}
      >
        {desktop && <WorkspaceSkipLink chatInCenter={chatHere} />}
        {!desktop && !ownsHeader && <Header />}
        {desktop && <WorkspaceBar pathname={pathname} ws={ws} />}
        <StorageWarning />
        {/* Overlay panel open (the same state that renders the scrim): the chat behind it is inert, so it is modal for
            keyboard and assistive tech too. overlaySide is null when docked, off the gate and on phones: no attribute. */}
        <main className={styles.main} id="main" inert={ws.overlaySide !== null || undefined}>
          {chatHere && <ChatView />}
          {children}
        </main>
        {desktop && <WorkspaceCenterRail ws={ws} />}
        {desktop && (
          <WorkspacePane ws={ws} side="left">
            <div className={homeHostClass}>
              <HomeView />
            </div>
            <RecommendationsSlot />
          </WorkspacePane>
        )}
        {desktop && ws.hasRight && (
          <WorkspacePane ws={ws} side="right" extra={<SavedCount />}>
            <SavedPanel />
          </WorkspacePane>
        )}
        {desktop && <WorkspaceScrim ws={ws} />}
        {!desktop && !keyboardOpen && <BottomNav />}
        <Toasts />
        <PersonalizationTracker scope={storageScope} />
        <Sidebar open={sidebarOpen} onClose={closeSidebar} isAdmin={isAdmin} />
      </div>
    </WorkspaceContext.Provider>
    </Ctx.Provider>
    </ServerDayProvider>
  );
}
