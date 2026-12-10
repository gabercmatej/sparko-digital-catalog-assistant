"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { startNewChat, useStore } from "@/lib/store/store";
import { WORKSPACE_COOKIE, logoRestore, navCurrent, serializeWorkspaceHint, type WorkspaceHint, type WorkspaceMode } from "@/lib/desktopWorkspace";
import { Icon, type IconName } from "../ui/Icon";
import { useShell } from "../shell/AppShell";
import styles from "./DesktopWorkspace.module.css";

/*
 * S8 desktop workspace parts (wide window + fine pointer only, see src/lib/desktopWorkspace.ts). The shell
 * (src/components/shell/AppShell.tsx) keeps ONE tree on every device and adds these next to its `main#main`:
 * LEFT Domov | CENTER the Sparko chat (or the leaflet / full Moj katalog when the URL asks for them) | RIGHT Moj katalog.
 * - `/` and `/domov`: chat in the centre (`/domov` also opens the Domov panel); `/letak` and `/moj-katalog`: the page.
 * - Docked (>= 1280 px): both panels sit next to the chat and collapse to 56 px rails (remembered in the layout cookie).
 * - Overlay (1024-1279 px): the chat keeps the full width; a rail opens its panel over the chat (Esc / scrim closes).
 * S9 docked layout modes (`data-mode` on the shell, remembered in the layout cookie):
 * - "balanced" (default): Domov | Pogovor | Moj katalog as three equal columns.
 * - "expanded": the S8 grid (wide chat, fixed side panels), entered by clicking "Pogovor" in the bar.
 *   The Sparko logo returns to balanced and reopens both panels (client navigation only: the chat stays).
 */

export type Side = "left" | "right";
type Docked = Record<Side, boolean>;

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

export type WorkspacePanels = ReturnType<typeof useWorkspacePanels>;

/**
 * Panel state of the workspace. Starts from the layout cookie (`hint`) so the server and the hydrating client agree;
 * the cookie is rewritten whenever this window shows the workspace and removed when it no longer does.
 */
export function useWorkspacePanels({ desktop, docked, hint, pathname }: { desktop: boolean; docked: boolean; hint: WorkspaceHint | null; pathname: string }) {
  const [dockedOpen, setDockedOpen] = useState<Docked>(() => {
    const d = hint ? { left: hint.left, right: hint.right } : { left: true, right: true };
    return pathname === "/domov" ? { ...d, left: true } : d;
  });
  const [overlay, setOverlay] = useState<Side | null>(() => (pathname === "/domov" ? "left" : null));
  const [mode, setMode] = useState<WorkspaceMode>(() => hint?.mode ?? "balanced");
  const overlaySide = desktop && !docked ? overlay : null;
  const isOpen = (s: Side) => (docked ? dockedOpen[s] : overlaySide === s);
  const hasRight = pathname !== "/moj-katalog"; // the full Moj katalog is already in the centre

  // Route changes: `/domov` opens the Domov panel; any other navigation closes an overlay so the new page is visible.
  const [seenPath, setSeenPath] = useState(pathname);
  if (seenPath !== pathname) {
    setSeenPath(pathname);
    if (pathname === "/domov") {
      if (docked) {
        if (!dockedOpen.left) setDockedOpen({ ...dockedOpen, left: true });
      } else setOverlay("left");
    } else {
      setOverlay(null);
    }
  }

  useEffect(() => {
    if (desktop) writeCookie(serializeWorkspaceHint({ docked, ...dockedOpen, mode }));
    else if (document.cookie.split("; ").some((c) => c.startsWith(`${WORKSPACE_COOKIE}=`))) writeCookie(null);
  }, [desktop, docked, dockedOpen, mode]);

  // Keep keyboard focus on the control that replaces the one just pressed (rail <-> panel header).
  const railBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const headBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const focusNext = useRef<{ side: Side; to: "rail" | "head" } | null>(null);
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
    (f.to === "rail" ? railBtn.current[f.side] : headBtn.current[f.side])?.focus({ preventScroll: true });
  });

  const setOpen = (side: Side, open: boolean) => {
    if (docked) setDockedOpen((p) => ({ ...p, [side]: open }));
    else setOverlay(open ? side : null);
    focusNext.current = { side, to: open ? "head" : "rail" };
  };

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

  /** "Pogovor" in the bar: the docked workspace widens the chat (the S8 grid). Only a click changes the mode. */
  const expand = () => {
    if (docked) setMode("expanded");
  };
  /** The logo: back to three equal columns with both panels open (the overlay window only closes its overlay). */
  const restoreBalanced = () => {
    const r = logoRestore(docked);
    if ("closeOverlay" in r) return setOverlay(null);
    setMode(r.mode);
    setDockedOpen(r.open);
  };

  const state = (s: Side) => (s === "right" && !hasRight ? "none" : isOpen(s) ? "open" : "rail");
  return { docked, hasRight, overlaySide, isOpen, setOpen, state, setRailBtn, setHeadBtn, mode, expand, restoreBalanced };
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
    <header className={styles.bar} data-ws-bar data-mode={ws.docked ? ws.mode : undefined}>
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
            onClick={n.href === "/" ? (e) => plainClick(e) && ws.expand() : undefined}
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
