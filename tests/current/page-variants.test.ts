import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PAGE_VARIANT_CATALOGS, pageSrcSet, pageVariantSrc } from "@/config/pageVariants";
import catalogData from "@/data/catalog.json";

const pub = (p: string) => join(process.cwd(), "public", p);

describe("leaflet page variants (S7 R4 #3: two widths)", () => {
  it("every page of every listed catalog has its 800 px file", () => {
    const missing: string[] = [];
    for (const c of catalogData.catalogs) {
      if (!PAGE_VARIANT_CATALOGS.has(c.id)) continue;
      for (const p of c.pages) {
        const v = pageVariantSrc(p.image.src);
        if (!v || !existsSync(pub(v))) missing.push(p.image.src);
      }
    }
    expect(missing).toEqual([]);
  });

  it("every user-facing catalog is listed", () => {
    expect(catalogData.catalogs.map((c) => c.id).sort()).toEqual([...PAGE_VARIANT_CATALOGS].sort());
  });

  it("srcset lists both widths; an unlisted catalog gets none", () => {
    expect(pageSrcSet({ src: "/catalog/spar-4926/pages/page-01.webp", width: 1400 })).toBe(
      "/catalog/spar-4926/pages-800/page-01.webp 800w, /catalog/spar-4926/pages/page-01.webp 1400w",
    );
    expect(pageSrcSet({ src: "/catalog/other-0000/pages/page-01.webp", width: 1400 })).toBeUndefined();
  });
});
