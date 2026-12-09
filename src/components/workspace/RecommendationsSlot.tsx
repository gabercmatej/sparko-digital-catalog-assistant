"use client";
import { isPersonalizationAvailable } from "@/lib/personalization/flag";
import styles from "./RecommendationsSlot.module.css";

/**
 * Desktop workspace, left column: reserved, bounded place for personalised recommendations (Lead 4).
 * Renders nothing while personalization is OFF (the default) or while nobody passes content in, so wave 1 ships an
 * empty slot with zero visual effect.
 */
export function RecommendationsSlot({ children }: { children?: React.ReactNode }) {
  if (!isPersonalizationAvailable() || !children) return null;
  return (
    <section className={styles.slot} aria-label="Priporočila zate" data-ws-recommendations>
      {children}
    </section>
  );
}
