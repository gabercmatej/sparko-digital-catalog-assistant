import { describe, expect, it } from "vitest";
import { decideTabTarget } from "@/lib/a11y/focusTrap";

const items = ["a", "b", "c"];

describe("decideTabTarget", () => {
  it("empty list keeps focus on the container", () => {
    expect(decideTabTarget([], null, false, false)).toEqual({ action: "container" });
    expect(decideTabTarget([], null, true, true)).toEqual({ action: "container" });
  });
  it("Tab on last wraps to first", () => {
    expect(decideTabTarget(items, "c", true, false)).toEqual({ action: "focus", target: "a" });
  });
  it("Shift+Tab on first wraps to last", () => {
    expect(decideTabTarget(items, "a", true, true)).toEqual({ action: "focus", target: "c" });
  });
  it("middle and non-edge positions are left to the browser", () => {
    expect(decideTabTarget(items, "b", true, false)).toEqual({ action: "none" });
    expect(decideTabTarget(items, "b", true, true)).toEqual({ action: "none" });
    expect(decideTabTarget(items, "a", true, false)).toEqual({ action: "none" });
    expect(decideTabTarget(items, "c", true, true)).toEqual({ action: "none" });
  });
  it("single element wraps to itself in both directions", () => {
    expect(decideTabTarget(["x"], "x", true, false)).toEqual({ action: "focus", target: "x" });
    expect(decideTabTarget(["x"], "x", true, true)).toEqual({ action: "focus", target: "x" });
  });
  it("focus outside the container is pulled to first (Tab) or last (Shift+Tab)", () => {
    expect(decideTabTarget(items, "zzz", false, false)).toEqual({ action: "focus", target: "a" });
    expect(decideTabTarget(items, "zzz", false, true)).toEqual({ action: "focus", target: "c" });
    expect(decideTabTarget(items, null, false, false)).toEqual({ action: "focus", target: "a" });
  });
  it("focus on the container itself (inside, not an item) is left alone", () => {
    expect(decideTabTarget(items, "container", true, false)).toEqual({ action: "none" });
  });
});
