/**
 * S9 desktop carousel arrows: pure state logic shared by the chat ProductCarousel and the Domov product rail
 * (hook: src/lib/useCarouselArrows.ts, buttons: src/components/ui/CarouselArrow.tsx). Unit-tested on its own.
 */

export type CarouselState = { overflow: boolean; canPrev: boolean; canNext: boolean };

export const NO_OVERFLOW: CarouselState = { overflow: false, canPrev: false, canNext: false };

/** Sub-pixel rounding and snap slack: closer than this to an end counts as being at that end. */
export const CAROUSEL_EDGE_PX = 4;

/** Which arrows a horizontal scroller needs, from its scroll geometry. Nothing overflows -> both arrows hidden. */
export function carouselState(scrollLeft: number, clientWidth: number, scrollWidth: number, edge = CAROUSEL_EDGE_PX): CarouselState {
  const max = Math.max(0, scrollWidth - clientWidth);
  if (clientWidth <= 0 || max <= 1) return NO_OVERFLOW;
  const x = Math.min(Math.max(0, scrollLeft), max);
  return { overflow: true, canPrev: x > edge, canNext: x < max - edge };
}

/** One arrow press scrolls about one page: most of the visible width (a card stays as context), at least 120 px. */
export function carouselPageDelta(clientWidth: number): number {
  return Math.max(120, Math.round(clientWidth * 0.85));
}

export function sameCarouselState(a: CarouselState, b: CarouselState): boolean {
  return a.overflow === b.overflow && a.canPrev === b.canPrev && a.canNext === b.canNext;
}
