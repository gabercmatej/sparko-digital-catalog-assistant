"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { startNewChat } from "@/lib/store/store";
import { useWorkspace } from "@/lib/useDesktopWorkspace";
import { Icon } from "../ui/Icon";
import { useShell } from "./AppShell";
import styles from "./Header.module.css";

export function Header() {
  const { openSidebar } = useShell();
  const router = useRouter();
  return (
    <header className={styles.header}>
      <button type="button" className="icon-btn" onClick={openSidebar} aria-label="Odpri meni">
        <Icon name="menu" size={24} />
      </button>
      <Link href="/" className={styles.logoLink} aria-label="Sparko">
        {/* Official SPARko mascot, derived from sparko_logo.png (trimmed, transparent background). */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/brand/sparko-logo-128.webp"
          srcSet="/brand/sparko-logo-128.webp 1x, /brand/sparko-logo-256.webp 2x"
          alt=""
          className={styles.mark}
          width={40}
          height={40}
        />
        <span className={styles.wordmark} aria-hidden="true">
          Sparko
        </span>
      </Link>
      <button
        type="button"
        className="icon-btn"
        aria-label="Nov pogovor"
        onClick={() => {
          startNewChat();
          router.push("/");
        }}
      >
        <Icon name="new-chat" size={24} />
      </button>
    </header>
  );
}

/**
 * Page-owned header for routes that replace the global logo header (currently Moj katalog):
 * menu button on the left, centered title, page actions (`children`) on the right.
 */
export function PageHeader({ title, children }: { title: string; children?: React.ReactNode }) {
  const { openSidebar } = useShell();
  // S8 desktop workspace: the workspace bar above already has the menu and the navigation, so the page header shrinks
  // to a left-aligned title with the page actions (no second menu button, no second centred bar).
  const { active: inWorkspace } = useWorkspace();
  if (inWorkspace) {
    return (
      <header className={`${styles.header} ${styles.pageHeaderWs}`}>
        <h1 className={styles.pageTitle}>{title}</h1>
        <div className={styles.pageActions}>{children}</div>
      </header>
    );
  }
  return (
    <header className={`${styles.header} ${styles.pageHeader}`}>
      <button type="button" className={`icon-btn ${styles.pageMenu}`} onClick={openSidebar} aria-label="Odpri meni">
        <Icon name="menu" size={24} />
      </button>
      <h1 className={styles.pageTitle}>{title}</h1>
      <div className={styles.pageActions}>{children}</div>
    </header>
  );
}
