import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("./src", import.meta.url));
/** Historical unit tests are PINNED to the V3.1 dataset (and to 28. 10. 2026, tests/unit/setup.ts): new catalog data never changes their expected answers. */
const v31 = fileURLToPath(new URL("./tests/fixtures/datasets/v3.1/", import.meta.url));

/** Under full-suite parallel load, scrypt-heavy auth tests and whole-catalog walks run several seconds each; the 5 s vitest
 * default made them flaky (a timeout is not a failure of the code under test). Per-test budgets above this still win. */
const LOADED = { testTimeout: 30_000, hookTimeout: 30_000 };

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: [{ find: /^@\/data\/(.*)$/, replacement: `${v31}$1` }, { find: "@", replacement: src }] },
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node", setupFiles: ["tests/unit/setup.ts"], ...LOADED },
      },
      {
        // The live dataset (src/data) on the real release dates (tests/current/setup.ts pins 7. 12. 2026).
        resolve: { alias: [{ find: "@", replacement: src }] },
        test: { name: "current", include: ["tests/current/**/*.test.ts"], environment: "node", setupFiles: ["tests/current/setup.ts"], ...LOADED },
      },
    ],
  },
});
