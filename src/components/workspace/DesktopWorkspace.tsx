"use client";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { startNewChat, useStore } from "@/lib/store/store";
import { useDockedPanels } from "@/lib/useDesktopWorkspace";
import { ChatView } from "../chat/ChatView";
import { HomeView } from "../home/HomeView";
import { Icon, type IconName } from "../ui/Icon";
import { useShell } from "../shell/AppShell";
import { StorageWarning } from "../shell/StorageWarning";
import { RecommendationsSlot } from "./RecommendationsSlot";
import { SavedPanel } from "./SavedPanel";
import styles from "./DesktopWorkspace.module.css";

type Side = "left" | "right";
type Docked = Record<Side, boolean>;

/** Docked panel state (open / collapsed) survives reloads; a layout preference, not account data. */
const PANELS_KEY = "sparko:ws:panels";

function readDocked(): Docked {
  try {
    const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? "null") as Partial<Docked> | null;
    if (v && typeof v === "object") return { left: v.left !== false, right: v.right !== false };
  } catch {
    // unreadable or blocked storage: default layout
  }
  return { left: true, right: true };
}

const PANE: Record<Side, { id: string; title: string; icon: IconName; show: string; hide: string }> = {
  left: { id: "ws-domov", title: "Domov", icon: "home", show: "Pokaži Domov", hide: "Skrij Domov" },
  right: { id: "ws-moj-katalog", title: "Moj katalog", icon: "list", show: "Pokaži Moj katalog", hide: "Skrij Moj katalog" },
};

const NAV: { href: string; label: string }[] = [
  { href: "/", label: "Pogovor" },
  { href: "/domov", label: "Domov" },
  { href: "/moj-katalog", label: "Moj katalog" },
];

/**
 * S8 desktop workspace (wide window + fine pointer only, see src/lib/desktopWorkspace.ts): LEFT Domov | CENTER the
 * Sparko chat (or the leaflet / full Moj katalog when the URL asks for them) | RIGHT Moj katalog.
 * Same routes, store and page components as the mobile shell; only the composition differs.
 * - `/` and `/domov`: chat in the centre (`/domov` also opens the Domov panel); `/letak` and `/moj-katalog`: the page.
 * - Docked (>= 1280 px): both panels sit next to the chat and collapse to 56 px rails (remembered).
 * - Overlay (1024-1279 px): the chat keeps the full width; a rail opens its panel over the chat (Esc / scrim closes).
 */
export function DesktopWorkspace({ children, overlays }: { children: React.ReactNode; overlays: React.ReactNode }) {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const { openSidebar } = useShell();
  const docked = useDockedPanels();
  const { saved, hydrated } = useStore();
  const chatInCenter = pathname === "/" || pathname === "/domov";
  const hasRight = pathname !== "/moj-katalog"; // the full Moj katalog is already in the centre

  const [dockedOpen, setDockedOpen] = useState<Docked>(() => {
    const d = readDocked();
    return pathname === "/domov" ? { ...d, left: true } : d;
  });
  const [overlay, setOverlay] = useState<Side | null>(() => (pathname === "/domov" ? "left" : null));
  const overlaySide = docked ? null : overlay;
  const isOpen = (s: Side) => (docked ? dockedOpen[s] : overlaySide === s);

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

  // Reveal the page (globals.css hides it on gate-matching screens until the workspace has rendered).
  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-ws-live", "");
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(PANELS_KEY, JSON.stringify(dockedOpen));
    } catch {
      // storage unavailable: the layout simply is not remembered
    }
  }, [dockedOpen]);

  // Keep keyboard focus on the control that replaces the one just pressed (rail <-> panel header).
  const railBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const headBtn = useRef<Record<Side, HTMLButtonElement | null>>({ left: null, right: null });
  const focusNext = useRef<{ side: Side; to: "rail" | "head" } | null>(null);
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

  const count = hydrated ? saved.length : 0;
  const state = (s: Side) => (s === "right" && !hasRight ? "none" : isOpen(s) ? "open" : "rail");

  const pane = (side: Side, content: React.ReactNode, extra?: React.ReactNode) => {
    const p = PANE[side];
    const open = isOpen(side);
    return (
      <aside className={styles.side} data-side={side} aria-label={p.title}>
        <div className={styles.rail} hidden={docked && open}>
          <button
            ref={(el) => {
              railBtn.current[side] = el;
            }}
            type="button"
            className={styles.railBtn}
            aria-expanded={open}
            aria-controls={p.id}
            aria-label={open ? p.hide : p.show}
            title={open ? p.hide : p.show}
            onClick={() => setOpen(side, !open)}
          >
            <Icon name={p.icon} size={22} />
            {side === "right" && count > 0 && (
              <span className={styles.badge} aria-hidden="true">
                {count > 99 ? "99+" : count}
              </span>
            )}
          </button>
        </div>
        <div id={p.id} className={styles.panel} data-overlay={!docked || undefined} hidden={!open}>
          <div className={styles.paneHead}>
            <h2 className={styles.paneTitle}>
              {p.title}
              {extra}
            </h2>
            <button
              ref={(el) => {
                headBtn.current[side] = el;
              }}
              type="button"
              className="icon-btn"
              aria-expanded={true}
              aria-controls={p.id}
              aria-label={p.hide}
              title={p.hide}
              onClick={() => setOpen(side, false)}
            >
              <Icon name={docked ? (side === "left" ? "chevron-left" : "chevron-right") : "close"} size={20} />
            </button>
          </div>
          <div className={styles.paneBody}>{content}</div>
        </div>
      </aside>
    );
  };

  return (
    <div className={styles.ws} data-workspace={docked ? "docked" : "overlay"} data-left={state("left")} data-right={state("right")}>
      {/* Domov sits before the chat in the tab order; this first stop jumps straight to the composer (or the page). */}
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
      <header className={styles.bar}>
        <button type="button" className="icon-btn" onClick={openSidebar} aria-label="Odpri meni">
          <Icon name="menu" size={24} />
        </button>
        <Link href="/" className={styles.logo} aria-label="Sparko">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/sparko-logo-128.webp" srcSet="/brand/sparko-logo-128.webp 1x, /brand/sparko-logo-256.webp 2x" alt="" width={36} height={36} />
          <span aria-hidden="true">Sparko</span>
        </Link>
        <nav className={styles.nav} aria-label="Glavna navigacija">
          {NAV.map((n) => (
            <Link key={n.href} href={n.href} className={styles.navLink} aria-current={pathname === n.href ? "page" : undefined}>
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
      <StorageWarning />
      <div className={styles.cols}>
        {pane(
          "left",
          <>
            <div className={styles.homeHost}>
              <HomeView />
            </div>
            <RecommendationsSlot />
          </>,
        )}
        <div className={styles.center}>
          <main className={styles.main} id="main">
            {chatInCenter ? (
              <div className={styles.chatSlot}>
                <ChatView />
              </div>
            ) : (
              children
            )}
          </main>
        </div>
        {hasRight &&
          pane(
            "right",
            <SavedPanel />,
            hydrated ? <span className={styles.count}> ({count})</span> : null,
          )}
        {overlaySide && <div className={styles.scrim} onClick={() => setOpen(overlaySide, false)} aria-hidden="true" />}
      </div>
      {overlays}
    </div>
  );
}
