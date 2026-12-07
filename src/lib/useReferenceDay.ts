"use client";
import { createContext, createElement, useContext, useMemo } from "react";
import { installClientToday } from "./clock";
import { retentionNotice } from "./catalogRetention";
import { hasCurrentOffers, hasShoppableOffers } from "./catalogRetention";
import { dayToDate } from "./clock";

export { dayToDate };

type ServerDay = { day: string | null; label: string | null };

const ServerDayContext = createContext<ServerDay>({ day: null, label: null });

/**
 * S7 clock (CONTRACTS §1): the server computes "today" once per request ((app)/layout.tsx -> AppShell) and this provider
 * hands it to client components (context, identical in the server render and in hydration, so no mismatch) and to plain
 * client code (`installClientToday`, read by promoCalendar.referenceDate()). The browser clock never decides validity.
 */
export function ServerDayProvider({ day, label = null, children }: { day: string; label?: string | null; children: React.ReactNode }) {
  installClientToday(day);
  const value = useMemo(() => ({ day, label }), [day, label]);
  return createElement(ServerDayContext.Provider, { value }, children);
}

/** The server's reference day ("YYYY-MM-DD", Europe/Ljubljana), or null outside the signed-in shell. */
export function useReferenceDay(): string | null {
  return useContext(ServerDayContext).day;
}

/** "Testni datum: …" while the server clock is overridden for tests (never in production), else null. */
export function useTestClockLabel(): string | null {
  return useContext(ServerDayContext).label;
}

/** The catalog retention notice for the server day (catalogRetention.retentionNotice), or null when not due. */
export function useRetentionNotice(): string | null {
  const day = useReferenceDay();
  return useMemo(() => (day ? retentionNotice(dayToDate(day)) : null), [day]);
}

/** Is any offer shoppable on the server day? null outside the shell (day unknown). */
export function useHasShoppableOffers(): boolean | null {
  const day = useReferenceDay();
  return useMemo(() => (day ? hasShoppableOffers(dayToDate(day)) : null), [day]);
}

/** Is any user-facing offer current on the server day? null outside the shell (day unknown). */
export function useHasCurrentOffers(): boolean | null {
  const day = useReferenceDay();
  return useMemo(() => (day ? hasCurrentOffers(dayToDate(day)) : null), [day]);
}
