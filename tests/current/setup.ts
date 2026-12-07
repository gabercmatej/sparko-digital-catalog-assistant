/**
 * Clock for the "current" project (live src/data): the client-testing release day, 7. 12. 2026 12:00 Ljubljana.
 * Tests that need another day call vi.setSystemTime(...) or pass an explicit `now`.
 */
import { beforeEach, vi } from "vitest";

export const RELEASE_NOW = new Date("2026-12-07T11:00:00Z");

function pinClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(RELEASE_NOW);
}

pinClock();

beforeEach(() => {
  pinClock();
});
