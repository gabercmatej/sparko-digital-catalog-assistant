import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("./src", import.meta.url));
/** Historical unit tests are PINNED to the V3.1 dataset (and to 28. 10. 2026, tests/unit/setup.ts): new catalog data never changes their expected answers. */
const v31 = fileURLToPath(new URL("./tests/fixtures/datasets/v3.1/", import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: [{ find: /^@\/data\/(.*)$/, replacement: `${v31}$1` }, { find: "@", replacement: src }] },
        test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node", setupFiles: ["tests/unit/setup.ts"] },
      },
      {
        // The live dataset (src/data) on the real release dates (tests/current/setup.ts pins 7. 12. 2026).
        resolve: { alias: [{ find: "@", replacement: src }] },
        test: { name: "current", include: ["tests/current/**/*.test.ts"], environment: "node", setupFiles: ["tests/current/setup.ts"] },
      },
    ],
  },
});
