"use client";
import { useSyncExternalStore } from "react";
import { hasShoppableOffers } from "./catalogRetention";

const subscribe = () => () => {};

/**
 * Client-only "is any offer shoppable today?" (WP0; retained catalogs count, see catalogRetention). The answer depends on the client clock, which can differ from the
 * server's (midnight, clock skew), so the server render and the hydration pass use `null` ("not known yet") and the
 * real answer is only read after hydration — no hydration mismatch.
 */
export function useHasCurrentOffers(): boolean | null {
  return useSyncExternalStore(subscribe, () => hasShoppableOffers(), () => null);
}
