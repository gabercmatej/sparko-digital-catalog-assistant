/**
 * S7 FINAL demo finding: the extractor's "packshot" crop is sometimes a logo strip or a price badge
 * (83x16, 175x48). Such crops keep their image (an image problem never drops an offer) but are flagged
 * needs_review instead of acceptable_source. Runs scripts/ingest/assets.py on synthetic crops in a temp dir.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pythonBin } from "../../scripts/ingest/lib/adapters";
import { stageProductImages } from "../../scripts/ingest/lib/stage";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const SIZES: Record<string, [number, number]> = { pack: [300, 300], wide: [300, 150], banner: [83, 16], badge: [175, 48], thin: [400, 60] };
const hash = (name: string) => name.padEnd(64, "0").replace(/[^0-9a-f]/g, "a").slice(0, 64);

describe("product image quality from packshot geometry", () => {
  it("flags banner- and badge-shaped packshot crops needs_review and keeps pack-shaped ones acceptable_source", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sparko-assets-"));
    dirs.push(d);
    const crops = path.join(d, "crops");
    fs.mkdirSync(crops);
    const spec = Object.entries(SIZES).map(([n, [w, h]]) => [path.join(crops, `${hash(n)}.png`), w, h]);
    const py = spawnSync(
      pythonBin(),
      ["-c", "import json,sys,random\nfrom PIL import Image\nrandom.seed(7)\nfor p,w,h in json.loads(sys.argv[1]):\n  im=Image.new('RGB',(w,h))\n  im.putdata([(random.randrange(256),)*3 for _ in range(w*h)])\n  im.save(p)", JSON.stringify(spec)],
      { encoding: "utf8" },
    );
    expect(py.status, py.stderr).toBe(0);
    const res = stageProductImages(
      d,
      path.join(d, "none.pdf"),
      crops,
      Object.keys(SIZES).map((n) => ({ productId: n, contentHash: hash(n), pageIndex: 0, bbox: null })),
      path.join(d, "public"),
    );
    const q = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.quality]));
    expect(q).toEqual({ pack: "acceptable_source", wide: "acceptable_source", banner: "needs_review", badge: "needs_review", thin: "needs_review" });
    for (const n of Object.keys(SIZES)) expect(fs.existsSync(path.join(d, "public", "products", `${n}.webp`))).toBe(true);
  }, 60_000);
});
