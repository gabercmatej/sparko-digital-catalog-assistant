import path from "node:path";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { assetFile } from "../../scripts/ingest/lib/paths";

// Lead 5 security review item 13: dataset image srcs must never resolve outside the public roots.
describe("assetFile containment", () => {
  const root = path.join(os.tmpdir(), "sparko-assetfile-root", "public");
  const bs = String.fromCharCode(92);

  it("maps plain public paths under the root", () => {
    expect(assetFile([root], "/catalog/x/pages/page-001.webp")).toBe(path.join(root, "catalog", "x", "pages", "page-001.webp"));
    expect(assetFile([root], "/products/p-1.webp")).toBe(path.join(root, "products", "p-1.webp"));
  });

  it.each([
    "/catalog/../../secret.webp",
    "/./products/x.webp",
    `/catalog/..${bs}..${bs}secret.webp`,
    `/catalog${bs}..${bs}..${bs}secret.webp`,
    "/C:/Windows/win.ini",
    "/catalog/a\u0000b.webp",
    "",
    "/",
  ])("rejects %j", (src) => {
    expect(() => assetFile([root], src)).toThrow(/not a plain public path/);
  });
});
