"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { startNewChat, useStore } from "@/lib/store/store";
import {
  ALL_OPEN,
  FOCUS_PRESET,
  WORKSPACE_COOKIE,
  isChatRoute,
  logoRestore,
  navCurrent,
  serializeWorkspaceHint,
  workspaceMode,
  type Column,
  type OpenColumns,
  type WorkspaceHint,
} from "@/lib/desktopWorkspace";
import { Icon, type IconName } from "../ui/Icon";
import { useShell } from "../shell/AppShell";
import styles from "./DesktopWorkspace.module.css";

/*
 * S8 desktop workspace parts (wide window + fine pointer only, see src/lib/desktopWorkspace.ts). The shell
 * (src/components/shell/AppShell.tsx) keeps ONE tree on every device and adds these next to its `main#main`:
 * LEFT Domov | CENTER the Sparko chat (or the leaflet / full Moj katalog when the URL asks for them) | RIGHT Moj katalog.
 * - `/` and `/domov`: chat in the centre (`/domov` also opens the Domov panel); `/letak` and `/moj-katalog`: the page.
 * - Docked (>= 1280 px): every open column takes an equal share; a collapsed one is a 56 px icon rail (remembered in
 *   the layout cookie). The bar items are focus presets: Domov / Pogovor / Moj katalog wide, the other two as rails;
 *   the logo opens all three. The order is always Domov | Pogovor | Moj katalog, and nothing is remounted: a collapsed
 *   Pogovor keeps the chat mounted (only hidden by CSS).
 * - Overlay (1024-1279 px): the chat keeps the full width; a rail opens its panel over the chat (Esc / scrim closes).
 */

export type Side = "left" | "right";

const PANE: Record<Side, { id: string; title: string; icon: IconName; show: string; hide: string }> = {
  left: { id: "ws-domov", title: "Domov", icon: "home", show: "Pokaži Domov", hide: "Skrij Domov" },
  right: { id: "ws-moj-katalog", title: "Moj katalog", icon: "list", show: "Pokaži Moj katalog", hide: "Skrij Moj katalog" },
};

const NAV: { href: string; label: string }[] = [
  { href: "/domov", label: "Domov" },
  { href: "/", label: "Pogovor" },
  { href: "/moj-katalog", label: "Moj katalog" },
];

function writeCookie(value: string | null) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie =
    value === null
      ? `${WORKSPACE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
      : `${WORKSPACE_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

/** A same-tab left click (a Ctrl/Cmd/Shift click opens a new tab and must not change this window's layout). */
const plainClick = (e: React.MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/** The open columns a route needs: `/domov` shows Domov; a page (/letak, /moj-katalog, ...) and `/` show the centre. */
function routeNeeds(open: OpenColumns, pathname: string): OpenColumns {
  if (pathname === "/domov") return open.left ? open : { ...open, left: true };
  return open.center ? open : { ...open, center: true };
}

export type WorkspacePanels = ReturnType<typeof useWorkspacePanels>;

/**
 * Panel state of the workspace. Starts from the layout cookie (`hint`) so the server and the hydrating client agree;
 * the cookie is rewritten whenever this window shows the workspace and removed when it no longer does.
 */
export function useWorkspacePanels({ desktop, docked, hint, pathname }: { desktop: boolean; docked: boolean; hint: WorkspaceHint | null; pathname: string }) {
  const [open, setOpenCols] = useState<OpenColumns>(() =>
    routeNeeds(hint ? { left: hint.left, center: hint.center, right: hint.right } : { ...ALL_OPEN }, pathname),
  );
  const [overlay, setOverlay] = useState<Side | null>(() => (pathname === "/domov" ? "left" : null));
  // A focus preset chosen together with a navigation: applied when the route arrives (instead of the route default).
  const [intent, setIntent] = useState<{ path: string; open: OpenColumns } | null>(null);
  const overlaySide = desktop && !docked ? overlay : null;
  const isOpen = (s: Side) => (docked ? open[s] : overlaySide === s);
  const hasRight = pathname !== "/moj-katalog"; // the full Moj katalog is already in the centre
  const centerOpen = !docked || open.center;
  const mode = workspaceMode(open);

  // Route changes: a pending focus preset for this route wins; else `/domov` opens the Domov panel and any other
  // route shows the centre. In overlay mode `/domov` opens the Domov overlay and any other navigation closes it.
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    if (intent) setIntent(null);
    if (docked) {
      const next = intent && intent.path === pathname ? intent.open : routeNeeds(open, pathname);
      if (next !== open) setOpenCols(next);
    } else if (pathname === "/domov") setOverlay("left");
    else setOverlay(null);
  }

  useEffect(() => {
    if (desktop) writeCookie(serializeWorkspaceHint({ docked, ...open }));
    else if (document.cookie.split("; ").some((c) => c.startsWith(`${WORKSPACE_COOKIE}=`))) writeCookie(null);
  }, [desktop, docked, open]);

  // Keep keyboard focus on the control that replaces the one just pressed (rail <-> panel header).
  const railBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const headBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const focusNext = useRef<{ side: Side | "center"; to: "rail" | "head" } | null>(null);
  // Ref setters for the panes (a pane must not write into the hook's refs itself: they are this hook's state).
  const setRailBtn = useCallback((side: Side, el: HTMLButtonElement | null) => {
    railBtn.current[side] = el;
  }, []);
  const setHeadBtn = useCallback((side: Side, el: HTMLButtonElement | null) => {
    headBtn.current[side] = el;
  }, []);
  useEffect(() => {
    const f = focusNext.current;
    if (!f) return;
    focusNext.current = null;
    if (f.side === "center") return document.getElementById("chat-input")?.focus({ preventScroll: true });
    (f.to === "rail" ? railBtn.current[f.side] : headBtn.current[f.side])?.focus({ preventScroll: true });
  });

  /** At least one docked column stays open: the last open one cannot be collapsed. */
  const canCollapse = (c: Column) => {
    if (!docked) return true;
    const others = (["left", "center", "right"] as const).filter((k) => k !== c && open[k] && (k !== "right" || hasRight));
    return others.length > 0;
  };

  const setOpen = (side: Side, value: boolean) => {
    if (docked) {
      if (!value && !canCollapse(side)) return;
      setOpenCols((p) => ({ ...p, [side]: value }));
    } else setOverlay(value ? side : null);
    focusNext.current = { side, to: value ? "head" : "rail" };
  };
  const openCenter = () => {
    setOpenCols((p) => (p.center ? p : { ...p, center: true }));
    focusNext.current = { side: "center", to: "head" };
  };
  /** Shows the chat column (a conversation was opened or sent from elsewhere). Stable: safe in context values. */
  const revealChat = useCallback(() => setOpenCols((p) => (p.center ? p : { ...p, center: true })), []);

  // Esc closes an overlay panel (not while a dialog such as the product sheet or the menu has focus: Esc is theirs).
  useEffect(() => {
    if (!overlaySide) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if ((e.target as Element | null)?.closest?.('[role="dialog"]')) return;
      setOverlay(null);
      focusNext.current = { side: overlaySide, to: "rail" };
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [overlaySide]);

  /**
   * A bar item on the docked workspace: its focus preset (that column wide, the other two rails), again on every click.
   * `path` is where the click navigates (the preset is applied now and once more when that route arrives).
   */
  const focus = (href: string, path: string) => {
    const preset = FOCUS_PRESET[href];
    if (!docked || !preset) return;
    setOpenCols({ ...preset });
    setIntent(path === pathname ? null : { path, open: { ...preset } });
  };
  /** The logo: all three columns open (the overlay window only closes its overlay). */
  const restoreBalanced = () => {
    const r = logoRestore(docked);
    if ("closeOverlay" in r) return setOverlay(null);
    setOpenCols(r.open);
    setIntent(null);
  };

  const state = (s: Side) => (s === "right" && !hasRight ? "none" : isOpen(s) ? "open" : "rail");
  return {
    docked,
    hasRight,
    overlaySide,
    isOpen,
    open,
    centerOpen,
    canCollapse,
    setOpen,
    openCenter,
    revealChat,
    state,
    setRailBtn,
    setHeadBtn,
    mode,
    focus,
    restoreBalanced,
  };
}

/** First tab stop: jumps straight to the chat composer (or to the page when the centre shows a page). */
export function WorkspaceSkipLink({ chatInCenter }: { chatInCenter: boolean }) {
  return (
    <a
      href="#main"
      className={styles.skip}
      onClick={(e) => {
        const target = document.getElementById(chatInCenter ? "chat-input" : "main");
        if (!target) return;
        e.preventDefault();
        if (!chatInCenter) target.setAttribute("tabindex", "-1");
        target.focus();
      }}
    >
      {chatInCenter ? "Skoči na sporočilo za Sparka" : "Skoči na vsebino"}
    </a>
  );
}

/** Top bar: menu, logo, the three destinations (instead of the phone's bottom nav) and "Nov pogovor". */
export function WorkspaceBar({ pathname, ws }: { pathname: string; ws: WorkspacePanels }) {
  const router = useRouter();
  const { openSidebar } = useShell();
  const { saved, hydrated } = useStore();
  const count = hydrated ? saved.length : 0;
  return (
    <header className={styles.bar} data-ws-bar>
      <button type="button" className="icon-btn" onClick={openSidebar} aria-label="Odpri meni">
        <Icon name="menu" size={24} />
      </button>
      <Link href="/" className={styles.logo} aria-label="SPARko – uravnotežen pogled" onClick={(e) => plainClick(e) && ws.restoreBalanced()}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/sparko-logo-128.webp" srcSet="/brand/sparko-logo-128.webp 1x, /brand/sparko-logo-256.webp 2x" alt="" width={36} height={36} />
        <span aria-hidden="true">Sparko</span>
      </Link>
      <nav className={styles.nav} aria-label="Glavna navigacija">
        {NAV.map((n) => (
          <Link
            key={n.href}
            href={n.href}
            className={styles.navLink}
            aria-current={navCurrent(n.href, pathname, ws) ? "page" : undefined}
            onClick={(e) => {
              if (!ws.docked || !plainClick(e)) return; // overlay mode and new-tab clicks: the plain link
              if (n.href === "/moj-katalog") {
                // Docked: Moj katalog is the right column (wide); the chat route stays, so nothing is remounted.
                e.preventDefault();
                const path = isChatRoute(pathname) ? pathname : "/";
                ws.focus(n.href, path);
                if (path !== pathname) router.push(path);
              } else ws.focus(n.href, n.href);
            }}
          >
            {n.label}
            {n.href === "/moj-katalog" && count > 0 && (
              <span className={styles.navBadge} aria-label={`${count} izdelkov`}>
                {count > 99 ? "99+" : count}
              </span>
            )}
          </Link>
        ))}
      </nav>
      <button
        type="button"
        className={`btn btn-secondary btn-sm ${styles.newChat}`}
        onClick={() => {
          startNewChat();
          ws.revealChat();
          router.push("/");
        }}
      >
        <Icon name="new-chat" size={18} />
        Nov pogovor
      </button>
    </header>
  );
}

/** One side of the workspace: a 56 px rail button and/or the panel (docked next to the chat, or as an overlay). */
export function WorkspacePane({ ws, side, extra, children }: { ws: WorkspacePanels; side: Side; extra?: React.ReactNode; children: React.ReactNode }) {
  const p = PANE[side];
  const open = ws.isOpen(side);
  const { saved, hydrated } = useStore();
  const count = hydrated ? saved.length : 0;
  return (
    // While the OTHER pane is open as an overlay this one (rail included) is behind the scrim: inert, like #main.
    <aside className={styles.side} data-side={side} aria-label={p.title} inert={(ws.overlaySide !== null && ws.overlaySide !== side) || undefined}>
      <div className={styles.rail} hidden={ws.docked && open}>
        <button
          ref={(el) => {
            ws.setRailBtn(side, el);
          }}
          type="button"
          className={styles.railBtn}
          aria-expanded={open}
          aria-controls={p.id}
          aria-label={open ? p.hide : p.show}
          title={open ? p.hide : p.show}
          onClick={() => ws.setOpen(side, !open)}
        >
          <Icon name={p.icon} size={22} />
          {side === "right" && count > 0 && (
            <span className={styles.badge} aria-hidden="true">
              {count > 99 ? "99+" : count}
            </span>
          )}
        </button>
      </div>
      <div id={p.id} className={styles.panel} data-overlay={!ws.docked || undefined} hidden={!open}>
        <div className={styles.paneHead}>
          <h2 className={styles.paneTitle}>
            {p.title}
            {extra}
          </h2>
          <button
            ref={(el) => {
              ws.setHeadBtn(side, el);
            }}
            type="button"
            className="icon-btn"
            aria-expanded={true}
            aria-controls={p.id}
            aria-label={p.hide}
            title={p.hide}
            aria-disabled={!ws.canCollapse(side) || undefined}
            onClick={() => ws.setOpen(side, false)}
          >
            <Icon name={ws.docked ? (side === "left" ? "chevron-left" : "chevron-right") : "close"} size={20} />
          </button>
        </div>
        <div className={styles.paneBody}>{children}</div>
      </div>
    </aside>
  );
}

/** Docked, Pogovor collapsed: its 56 px rail in the centre column (the chat itself stays mounted, hidden by CSS). */
export function WorkspaceCenterRail({ ws }: { ws: WorkspacePanels }) {
  if (!ws.docked || ws.centerOpen) return null;
  return (
    <div className={`${styles.side} ${styles.centerRail}`} data-center-rail>
      <div className={styles.rail}>
        <button
          type="button"
          className={styles.railBtn}
          aria-expanded={false}
          aria-controls="main"
          aria-label="Pokaži Pogovor"
          title="Pokaži Pogovor"
          onClick={ws.openCenter}
        >
          <Icon name="chat" size={22} />
        </button>
      </div>
    </div>
  );
}

/** Behind an overlay panel: click closes it. */
export function WorkspaceScrim({ ws }: { ws: WorkspacePanels }) {
  if (!ws.overlaySide) return null;
  const side = ws.overlaySide;
  return <div className={styles.scrim} data-ws-scrim onClick={() => ws.setOpen(side, false)} aria-hidden="true" />;
}

/** Saved count next to the Moj katalog pane title. */
export function SavedCount() {
  const { saved, hydrated } = useStore();
  return hydrated ? <span className={styles.count}> ({saved.length})</span> : null;
}

export const homeHostClass = styles.homeHost;
