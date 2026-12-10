import { describe, expect, it } from "vitest";
import { CAROUSEL_EDGE_PX, NO_OVERFLOW, carouselPageDelta, carouselState, sameCarouselState } from "@/lib/carouselArrows";

describe("carouselState", () => {
  it("hides both arrows when nothing overflows", () => {
    expect(carouselState(0, 600, 600)).toEqual(NO_OVERFLOW);
    expect(carouselState(0, 600, 400)).toEqual(NO_OVERFLOW);
    // One pixel of rounding is not overflow.
    expect(carouselState(0, 600, 601)).toEqual(NO_OVERFLOW);
    // Not laid out yet (hidden pane): no arrows.
    expect(carouselState(0, 0, 900)).toEqual(NO_OVERFLOW);
  });

  it("at the start only next is enabled", () => {
    expect(carouselState(0, 600, 1500)).toEqual({ overflow: true, canPrev: false, canNext: true });
  });

  it("in the middle both are enabled", () => {
    expect(carouselState(450, 600, 1500)).toEqual({ overflow: true, canPrev: true, canNext: true });
  });

  it("at the end only prev is enabled", () => {
    expect(carouselState(900, 600, 1500)).toEqual({ overflow: true, canPrev: true, canNext: false });
  });

  it("treats positions within the edge slack as the end (sub-pixel / snap)", () => {
    expect(carouselState(CAROUSEL_EDGE_PX, 600, 1500).canPrev).toBe(false);
    expect(carouselState(CAROUSEL_EDGE_PX + 1, 600, 1500).canPrev).toBe(true);
    expect(carouselState(900 - CAROUSEL_EDGE_PX, 600, 1500).canNext).toBe(false);
    expect(carouselState(900 - CAROUSEL_EDGE_PX - 1, 600, 1500).canNext).toBe(true);
    expect(carouselState(899.6, 600, 1500).canNext).toBe(false);
  });

  it("clamps overscroll (elastic scrolling) to the range", () => {
    expect(carouselState(-30, 600, 1500)).toEqual({ overflow: true, canPrev: false, canNext: true });
    expect(carouselState(2000, 600, 1500)).toEqual({ overflow: true, canPrev: true, canNext: false });
  });

  it("recomputes after a resize: a wider scroller that fits loses its arrows", () => {
    expect(carouselState(300, 600, 1000).overflow).toBe(true);
    expect(carouselState(0, 1000, 1000)).toEqual(NO_OVERFLOW);
  });
});

describe("carouselPageDelta", () => {
  it("scrolls about one page, keeping a little context", () => {
    expect(carouselPageDelta(600)).toBe(510);
    expect(carouselPageDelta(1000)).toBe(850);
  });
  it("never scrolls less than 120 px", () => {
    expect(carouselPageDelta(50)).toBe(120);
    expect(carouselPageDelta(0)).toBe(120);
  });
});

describe("sameCarouselState", () => {
  it("compares all three flags", () => {
    const a = { overflow: true, canPrev: false, canNext: true };
    expect(sameCarouselState(a, { ...a })).toBe(true);
    expect(sameCarouselState(a, { ...a, canPrev: true })).toBe(false);
    expect(sameCarouselState(a, { ...a, canNext: false })).toBe(false);
    expect(sameCarouselState(a, NO_OVERFLOW)).toBe(false);
  });
});
