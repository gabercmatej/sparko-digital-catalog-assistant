"use client";
import { useCallback, useEffect, useState } from "react";
import { NO_OVERFLOW, carouselPageDelta, carouselState, sameCarouselState, type CarouselState } from "./carouselArrows";

/**
 * Prev/next arrow state for a horizontal scroller (S9: chat ProductCarousel and the Domov rail, desktop workspace only).
 * `enabled` false (phones, tablets, workspace off): no listeners, no observers, no DOM work, state stays "no overflow".
 * Recomputed on scroll, on a size change of the scroller (ResizeObserver: window resize, panel collapse/expand, mode
 * switch) and on a change of its items (MutationObserver: product list change).
 */
export function useCarouselArrows(enabled: boolean): {
  ref: (el: HTMLElement | null) => void;
  state: CarouselState;
  page: (dir: -1 | 1) => void;
} {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [state, setState] = useState<CarouselState>(NO_OVERFLOW);
  const ref = useCallback((node: HTMLElement | null) => setEl(node), []);

  useEffect(() => {
    if (!enabled || !el) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const next = carouselState(el.scrollLeft, el.clientWidth, el.scrollWidth);
      setState((prev) => (sameCarouselState(prev, next) ? prev : next));
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    schedule();
    el.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(el);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(schedule);
    mo?.observe(el, { childList: true });
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [enabled, el]);

  const page = useCallback(
    (dir: -1 | 1) => {
      if (!el) return;
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollBy({ left: dir * carouselPageDelta(el.clientWidth), behavior: reduce ? "auto" : "smooth" });
    },
    [el],
  );

  return { ref, state: enabled ? state : NO_OVERFLOW, page };
}
