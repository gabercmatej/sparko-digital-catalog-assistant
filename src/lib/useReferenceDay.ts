"use client";
import { useSyncExternalStore } from "react";
import { retentionNotice } from "./catalogRetention";
import { referenceDate } from "./promoCalendar";

const subscribe = () => () => {};

/**
 * Client-only reference day ("YYYY-MM-DD", Europe/Ljubljana, real date). Server render and hydration use `null`
 * (pages may be prerendered at build time, and the client clock can differ), the real day is read after hydration.
 */
export function useReferenceDay(): string | null {
  return useSyncExternalStore(subscribe, () => referenceDate(), () => null);
}

/** Midday of a reference day, a safe `now` for date-only helpers. */
export function dayToDate(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

/** Client-only catalog retention notice (catalogRetention.retentionNotice), null before hydration or when not due. */
export function useRetentionNotice(): string | null {
  return useSyncExternalStore(subscribe, () => retentionNotice(), () => null);
}
