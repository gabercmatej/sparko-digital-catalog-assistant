import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CarouselArrow } from "@/components/ui/CarouselArrow";

/** S9 A1-05: docked carousel arrows stay mounted; with no overflow they keep an invisible, inert slot (no layout shift). */
const render = (overflow: boolean, canPrev = false, canNext = true) =>
  renderToStaticMarkup(createElement(CarouselArrow, { dir: "next", state: { overflow, canPrev, canNext }, onPage: () => {}, controls: "x" }));

describe("S9 A1-05: CarouselArrow reserved slot", () => {
  it("overflow: a real, labelled button", () => {
    const html = render(true);
    expect(html).toMatch(/^<button/);
    expect(html).toContain('aria-label="Naslednji izdelki"');
    expect(html).toContain('data-carousel-arrow="next"');
    expect(html).not.toMatch(/^<button[^>]*aria-hidden/);
  });
  it("no overflow: an aria-hidden placeholder, not a button, not focusable, no arrow marker", () => {
    const html = render(false);
    expect(html).not.toBe("");
    expect(html).toMatch(/^<span/);
    expect(html).toMatch(/^<span[^>]*aria-hidden="true"/);
    expect(html).toContain('data-carousel-arrow-slot="next"');
    expect(html).not.toContain("<button");
    expect(html).not.toContain("data-carousel-arrow=");
    expect(html).not.toContain("tabindex");
  });
  it("the placeholder keeps the button's box (same .arrow class) but is invisible", () => {
    const css = readFileSync("src/components/ui/CarouselArrow.module.css", "utf8");
    expect(css).toMatch(/\.reserved\s*\{[^}]*visibility:\s*hidden/);
    const src = readFileSync("src/components/ui/CarouselArrow.tsx", "utf8");
    expect(src).toMatch(/styles\.arrow\} \$\{styles\.reserved/);
  });
  it("the Domov rail mounts its arrow slots whenever docked (not only while the rail overflows)", () => {
    const src = readFileSync("src/components/home/HomeView.tsx", "utf8");
    // S9 hotfix 2: the arrows sit beside the cards (prev before the list, next after it).
    expect(src).toMatch(/\{railArrowsOn && <CarouselArrow dir="prev"[\s\S]*<ul[\s\S]*\{railArrowsOn && <CarouselArrow dir="next"/);
    expect(src).not.toMatch(/railArrowsOn && railArrows\.state\.overflow/);
  });
});
