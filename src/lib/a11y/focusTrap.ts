"use client";
import { useEffect, useRef, type RefObject } from "react";

/** Elements a keyboard user can tab to (tabindex="-1" is programmatically focusable only, so excluded). */
export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type TabDecision<T> = { action: "none" } | { action: "focus"; target: T } | { action: "container" };

/**
 * Pure Tab-key decision for a focus trap. `items` is the ordered list of focusable elements inside the container,
 * `active` the currently focused element, `activeInside` whether it is inside the container.
 * - empty list: keep focus on the container itself
 * - focus outside the container: pull it to the first (Tab) or last (Shift+Tab) item
 * - Tab on last wraps to first, Shift+Tab on first wraps to last
 * - otherwise "none" (let the browser move focus normally)
 */
export function decideTabTarget<T>(items: readonly T[], active: T | null, activeInside: boolean, shift: boolean): TabDecision<T> {
  if (items.length === 0) return { action: "container" };
  const first = items[0];
  const last = items[items.length - 1];
  if (!activeInside) return { action: "focus", target: shift ? last : first };
  if (shift && active === first) return { action: "focus", target: last };
  if (!shift && active === last) return { action: "focus", target: first };
  return { action: "none" };
}

/** Visible, enabled, tabbable descendants of `container` (not inside [inert] / [hidden]). */
export function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.closest("[inert],[hidden]") && el.getClientRects().length > 0,
  );
}

/** Handles one keydown for a trap; returns true if it intercepted the Tab. */
export function handleTrapKeydown(e: KeyboardEvent, container: HTMLElement): boolean {
  if (e.key !== "Tab" || e.defaultPrevented) return false;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const d = decideTabTarget(getFocusable(container), active, !!active && active !== container && container.contains(active), e.shiftKey);
  if (d.action === "none") return false;
  e.preventDefault();
  (d.action === "focus" ? d.target : container).focus({ preventScroll: true });
  return true;
}

/** Open traps, innermost last: only the most recently opened modal handles Tab (nested sheets must not fight). */
const trapStack: object[] = [];

/**
 * Modal focus containment: while `open`, Tab/Shift+Tab stay inside `containerRef`; optionally moves focus in on open
 * (without scrolling) and restores it to the previously focused element on close. Escape handling stays with the caller.
 */
export function useModalFocus(
  containerRef: RefObject<HTMLElement | null>,
  open: boolean,
  opts: { restoreFocus?: boolean; initialFocus?: boolean; preferFirstFocusable?: boolean } = {},
) {
  const optsRef = useRef(opts);
  useEffect(() => {
    optsRef.current = opts;
  });

  useEffect(() => {
    if (!open) return;
    const { restoreFocus = true, initialFocus = true, preferFirstFocusable = false } = optsRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;
    if (container && initialFocus && !container.contains(document.activeElement)) {
      const target =
        container.querySelector<HTMLElement>("[data-autofocus]") ?? (preferFirstFocusable ? getFocusable(container)[0] : undefined) ?? container;
      target.focus({ preventScroll: true });
    }
    const token = {};
    trapStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      const c = containerRef.current;
      if (c && trapStack[trapStack.length - 1] === token) handleTrapKeydown(e, c);
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const i = trapStack.lastIndexOf(token);
      if (i >= 0) trapStack.splice(i, 1);
      if (restoreFocus && opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open, containerRef]);
}
