/**
 * Date shim for engines that read the wall clock (V1 has no clock injection).
 *
 * While installed, `new Date()` and `Date.now()` return the pinned instant plus the real time elapsed since
 * installation (so timers and ordering stay sane); `new Date(x)`, `Date.UTC`, `Date.parse` are untouched.
 */
const RealDate = Date;

export type ClockHandle = { restore(): void };

export function installClock(pinnedIso: string): ClockHandle {
  const pinned = RealDate.parse(pinnedIso);
  if (Number.isNaN(pinned)) throw new Error(`invalid pinned time: ${pinnedIso}`);
  const startedAt = RealDate.now();
  const nowMs = () => pinned + (RealDate.now() - startedAt);

  class ShimDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(nowMs());
      else super(...(args as [number]));
    }
    static now(): number {
      return nowMs();
    }
  }
  (globalThis as { Date: DateConstructor }).Date = ShimDate as unknown as DateConstructor;
  return {
    restore() {
      (globalThis as { Date: DateConstructor }).Date = RealDate;
    },
  };
}

/** Runs `fn` with the clock pinned. Not re-entrant across different instants: callers group by instant. */
export async function withClock<T>(pinnedIso: string, fn: () => Promise<T>): Promise<T> {
  const h = installClock(pinnedIso);
  try {
    return await fn();
  } finally {
    h.restore();
  }
}
