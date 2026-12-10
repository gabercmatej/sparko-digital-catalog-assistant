// S9 A4-03: the dataset a build serves, for .next/sparko-build.json. Read from the repo at build time (datasets/current.json
// and the version's manifest); nothing is fetched at runtime. Pure apart from reading files under `root`; never throws.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * `{ dataset: { id, previous, manifestSha256 } }` from `<root>/datasets/current.json`, or `{ dataset: null, datasetError }`
 * when the pointer or manifest cannot be read. `id` is the dataset version (date + first 12 hex of the content digest).
 */
export function datasetMarker(root) {
  try {
    const ptr = JSON.parse(fs.readFileSync(path.join(root, "datasets", "current.json"), "utf8"));
    if (typeof ptr.current !== "string" || !/^\d{8}-[0-9a-f]{12}$/.test(ptr.current)) throw new Error("datasets/current.json has no valid `current`");
    const manifest = fs.readFileSync(path.join(root, "datasets", ptr.current, "manifest.json"));
    return {
      dataset: {
        id: ptr.current,
        previous: typeof ptr.previous === "string" ? ptr.previous : null,
        manifestSha256: createHash("sha256").update(manifest).digest("hex"),
      },
    };
  } catch (err) {
    return { dataset: null, datasetError: err instanceof Error ? err.message.split("\n")[0] : "unknown" };
  }
}
