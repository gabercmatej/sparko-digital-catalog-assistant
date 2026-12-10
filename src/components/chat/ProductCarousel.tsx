"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { activeProducts } from "@/lib/activeCatalog";
import { useWorkspace } from "@/lib/useDesktopWorkspace";
import { useCarouselArrows } from "@/lib/useCarouselArrows";
import { CarouselArrow } from "../ui/CarouselArrow";
import { ProductMiniCard } from "../product/ProductMiniCard";
import { Icon } from "../ui/Icon";
import styles from "./ProductCarousel.module.css";

/** Horizontally scrollable carousel of all catalog products (editorial order), built from the same ProductMiniCard as the home rail. */
export function ProductCarousel({ onSelect }: { onSelect: (productId: string) => void }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [atEnd, setAtEnd] = useState(false);

  const update = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [update]);

  // S8 desktop workspace: the carousel is ONE tab stop (roving tabindex; arrows, Home and End move between cards), so the
  // keyboard reaches the composer in a few stops instead of after 200+ cards. Phones and tablets are unchanged.
  const { active: roving, docked: arrowsOn } = useWorkspace();
  const current = useRef(0);
  const roved = useRef(false); // tabindex was written at least once (workspace on); only then is there anything to undo
  const cards = () => [...(trackRef.current?.querySelectorAll<HTMLElement>('[role="listitem"] button') ?? [])].filter((b) => !b.closest("[aria-hidden=true]"));
  useEffect(() => {
    if (!roving) {
      if (!roved.current) return; // phones/tablets: no DOM work at all, cards keep no tabindex (as at 1ef96e3)
      roved.current = false; // desktop window left the gate: hand the cards back their native tab order
      for (const b of cards()) b.removeAttribute("tabindex");
      return;
    }
    roved.current = true;
    const list = cards();
    current.current = Math.min(current.current, Math.max(0, list.length - 1));
    list.forEach((b, i) => (b.tabIndex = i === current.current ? 0 : -1));
  });
  const onFocus = (e: React.FocusEvent) => {
    if (!roving) return;
    const list = cards();
    const i = list.indexOf(e.target as HTMLElement);
    if (i < 0) return;
    current.current = i;
    list.forEach((b, j) => (b.tabIndex = j === i ? 0 : -1));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!roving) return;
    const list = cards();
    const i = list.indexOf(e.target as HTMLElement);
    if (i < 0) return;
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    list[Math.max(0, Math.min(list.length - 1, to))]?.focus();
  };

  // S9 docked desktop workspace (>= 1280 px): visible prev/next arrows beside the track (shared with the Domov rail)
  // instead of the fade-edge chevron. Phones, tablets and the 1024-1279 overlay mode keep the S8 markup exactly (no
  // arrows, no observers, no id; the overlay keeps its in-track chevron and fade).
  const arrows = useCarouselArrows(arrowsOn);
  const trackId = useId();
  const arrowsRef = arrows.ref;
  const setTrack = useCallback(
    (el: HTMLDivElement | null) => {
      trackRef.current = el;
      arrowsRef(el);
    },
    [arrowsRef],
  );

  const next = () => {
    const el = trackRef.current;
    if (!el) return;
    el.scrollBy({ left: Math.max(120, el.clientWidth * 0.75), behavior: "smooth" });
  };

  return (
    <section className={styles.wrap} aria-label="Izdelki iz kataloga">
      <div className={styles.trackWrap} data-at-end={atEnd || undefined} data-arrows={arrowsOn || undefined}>
        {arrowsOn && <CarouselArrow dir="prev" state={arrows.state} onPage={arrows.page} controls={trackId} />}
        <div
          ref={setTrack}
          id={arrowsOn ? trackId : undefined}
          className={styles.track}
          onScroll={update}
          onFocus={onFocus}
          onKeyDown={onKeyDown}
          role="list"
          aria-label="Izdelki iz kataloga"
        >
          {activeProducts().map((p) => (
            <div role="listitem" key={p.id} className={styles.item}>
              <ProductMiniCard productId={p.id} rail onSelect={() => onSelect(p.id)} ariaLabelPrefix="Pokaži" />
            </div>
          ))}
        </div>
        {arrowsOn && <CarouselArrow dir="next" state={arrows.state} onPage={arrows.page} controls={trackId} />}
        {!arrowsOn && !atEnd && (
          <button type="button" className={styles.next} onClick={next} aria-label="Naslednji izdelki" tabIndex={-1}>
            <Icon name="chevron-right" size={20} strokeWidth={2} />
          </button>
        )}
      </div>
    </section>
  );
}
