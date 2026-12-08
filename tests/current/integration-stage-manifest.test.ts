// A-18: page-cache manifest keys are untrusted paths; stagePages copies them only after the assetFile check.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyPageFiles } from "../../scripts/ingest/lib/stage";

const tmp: string[] = [];
function dir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-stage-"));
  tmp.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("copyPageFiles (A-18)", () => {
  it("copies plain manifest keys, including nested ones", () => {
    const cache = dir();
    const dest = path.join(dir(), "catalog", "x");
    fs.mkdirSync(path.join(cache, "pages"), { recursive: true });
    fs.writeFileSync(path.join(cache, "cover.webp"), "c");
    fs.writeFileSync(path.join(cache, "pages", "1.webp"), "p1");
    copyPageFiles(cache, dest, ["cover.webp", "pages/1.webp"]);
    expect(fs.readFileSync(path.join(dest, "cover.webp"), "utf8")).toBe("c");
    expect(fs.readFileSync(path.join(dest, "pages", "1.webp"), "utf8")).toBe("p1");
  });

  it.each(["../escape.webp", "pages/../../escape.webp", "./a.webp", "a\\b.webp", "C:/a.webp", "a\0.webp", ""])(
    "refuses manifest key %j and copies nothing",
    (bad) => {
      const cache = dir();
      const dest = path.join(dir(), "catalog", "x");
      fs.writeFileSync(path.join(cache, "ok.webp"), "ok");
      expect(() => copyPageFiles(cache, dest, ["ok.webp", bad])).toThrow(/not a plain public path/);
      expect(fs.existsSync(dest)).toBe(false);
    },
  );
});
