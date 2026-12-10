"use client";
import type { CarouselState } from "@/lib/carouselArrows";
import { Icon } from "./Icon";
import styles from "./CarouselArrow.module.css";

const LABEL = { prev: "Prejšnji izdelki", next: "Naslednji izdelki" } as const;

/**
 * S9 desktop prev/next arrow of a product carousel (state from useCarouselArrows). A live button only while the content
 * overflows (otherwise an invisible, inert placeholder that keeps its slot); a real button (Tab, Enter, Space), never hover-only. At an end it stays focusable but aria-disabled, so
 * keyboard focus is not lost when the last page is reached. The caller places it outside the scroller (never over cards).
 */
export function CarouselArrow({ dir, state, onPage, controls }: { dir: "prev" | "next"; state: CarouselState; onPage: (dir: -1 | 1) => void; controls?: string }) {
  // S9 A1-05: the arrow stays mounted while nothing overflows, as an invisible reserved slot (no layout shift when
  // the list changes or the pane resizes); hidden from the accessibility tree and out of the tab order.
  if (!state.overflow)
    return (
      <span className={`${styles.arrow} ${styles.reserved}`} data-carousel-arrow-slot={dir} aria-hidden="true">
        <Icon name={dir === "prev" ? "chevron-left" : "chevron-right"} size={20} strokeWidth={2} />
      </span>
    );
  const can = dir === "prev" ? state.canPrev : state.canNext;
  return (
    <button
      type="button"
      className={styles.arrow}
      data-carousel-arrow={dir}
      aria-label={LABEL[dir]}
      aria-controls={controls}
      aria-disabled={!can || undefined}
      title={LABEL[dir]}
      onClick={() => {
        if (can) onPage(dir === "prev" ? -1 : 1);
      }}
    >
      <Icon name={dir === "prev" ? "chevron-left" : "chevron-right"} size={20} strokeWidth={2} />
    </button>
  );
}
