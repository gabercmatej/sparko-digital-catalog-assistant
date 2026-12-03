/**
 * Global unit-test clock (WP0). The app now uses the REAL Europe/Ljubljana date (no clamp into the catalog
 * window), so the catalog-content tests pin "now" to 28. 10. 2026 12:00 (Ljubljana), a day on which every
 * bundled catalog's offers are valid. Only Date is faked (timers stay real). Tests that need another day call
 * vi.setSystemTime(...) themselves or pass an explicit `now`; see tests/unit/reference-date.test.ts.
 */
import { beforeEach, vi } from "vitest";

export const TEST_NOW = new Date("2026-10-28T11:00:00Z");

function pinClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TEST_NOW);
}

// Also at file load: module-level code and test.each tables are evaluated before any beforeEach.
pinClock();

beforeEach(() => {
  pinClock();
});
