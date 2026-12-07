"use client";
import { useHasShoppableOffers } from "./useReferenceDay";

/**
 * "Is any offer shoppable today?" (WP0; retained catalogs count, see catalogRetention), for the SERVER day handed down
 * by ServerDayProvider (S7 clock), so the server render and hydration agree. null outside the signed-in shell.
 */
export function useHasCurrentOffers(): boolean | null {
  return useHasShoppableOffers();
}
