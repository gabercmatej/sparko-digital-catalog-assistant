/**
 * "Na kateri strani je sveže mleko?" → "Pa trajno mleko?": the elliptical follow-up asks for the page again
 * (dev run 22b3051: the second turn answered with the price and no page in 4 of 6 runs).
 */
import { describe, expect, it } from "vitest";
import { carriedAspect } from "@/lib/assistant/v2/state";

describe("carriedAspect", () => {
  it("carries the page question into an elliptical follow-up", () => {
    expect(carriedAspect("Na kateri strani kataloga je sveže mleko?", "Pa trajno mleko?")).toBe("page");
    expect(carriedAspect("na keri strani je sveze mleko", "Pa trajno mleko?")).toBe("page");
    expect(carriedAspect("Kje v katalogu najdem sveže mleko?", "In jogurt?")).toBe("page");
    expect(carriedAspect("Na kteri strani je tuborg?", "Kaj pa Laško?")).toBe("page");
    expect(carriedAspect("Na kateri strani je maslo?", "Skuta pa?")).toBe("page");
  });

  it("does not carry it when the follow-up asks its own question or pages results", () => {
    expect(carriedAspect("Na kateri strani je sveže mleko?", "Pa koliko stane trajno mleko?")).toBeNull();
    expect(carriedAspect("Na kateri strani je sveže mleko?", "Pa do kdaj velja?")).toBeNull();
    expect(carriedAspect("Na kateri strani je sveže mleko?", "Pokaži še druge")).toBeNull();
    expect(carriedAspect("Na kateri strani je sveže mleko?", "Trajno mleko")).toBeNull();
  });

  it("does not invent a page question", () => {
    expect(carriedAspect("Koliko stane sveže mleko?", "Pa trajno mleko?")).toBeNull();
    expect(carriedAspect(undefined, "Pa trajno mleko?")).toBeNull();
  });
});
