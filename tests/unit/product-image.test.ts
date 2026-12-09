import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProductImage } from "@/components/product/ProductImage";

const base = { name: "Nutella", brand: "Ferrero", image: { src: "/p/a-320.webp", width: 320, height: 320 } };
const variants = [
  { src: "/p/a-160.webp", width: 160, height: 160 },
  { src: "/p/a-320.webp", width: 320, height: 320 },
  { src: "/p/a-640.webp", width: 640, height: 640 },
];
const render = (image: Record<string, unknown>, props: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(ProductImage, { product: { ...base, image: { ...base.image, ...image } } as never, size: "row", ...props }));

describe("ProductImage", () => {
  it("builds srcSet and sizes from variants", () => {
    const html = render({ variants, quality: "verified_clean" });
    expect(html).toContain('srcSet="/p/a-160.webp 160w, /p/a-320.webp 320w, /p/a-640.webp 640w"');
    expect(html).toContain('sizes="64px"');
    expect(html).toContain('data-quality="verified_clean"');
  });
  it("uses per-size sizes values", () => {
    expect(render({ variants }, { size: "card" })).toContain('sizes="160px"');
    expect(render({ variants }, { size: "thumb" })).toContain('sizes="48px"');
  });
  it("legacy image (no quality/variants) renders a plain img", () => {
    const html = render({});
    expect(html).toContain("<img");
    expect(html).not.toContain("srcSet");
    expect(html).not.toContain("sizes=");
    expect(html).toContain('width="320"');
    expect(html).toContain('data-quality="acceptable_source"');
  });
  it.each(["needs_review", "missing"])("%s renders the fallback without an img", (quality) => {
    const html = render({ quality, variants });
    expect(html).not.toContain("<img");
    expect(html).toContain("<svg");
    expect(html).toContain(`data-quality="${quality}"`);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Ferrero Nutella"');
    expect(html).not.toMatch(/<(button|a)[ >]/);
  });
  it("object-fit contain class is present on the img (and never cover)", async () => {
    const html = render({});
    expect(html).toMatch(/<img[^>]*class="[^"]*img/);
    const css = (await import("node:fs")).readFileSync("src/components/product/ProductImage.module.css", "utf8");
    expect(css).toContain("object-fit: contain");
    expect(css).not.toContain("cover");
  });
  it("F7: white ground by default, but the grey ProductTile makes it transparent (one-tone tile as in s7-rc1)", async () => {
    const fs = await import("node:fs");
    const img = fs.readFileSync("src/components/product/ProductImage.module.css", "utf8");
    expect(img).toMatch(/\.root \{[^}]*background: var\(--product-image-ground, #fff\);/);
    const tile = fs.readFileSync("src/components/product/ProductTile.module.css", "utf8");
    expect(tile).toMatch(/\.media \{[^}]*--product-image-ground: transparent;/);
  });
  it("alt defaults to brand + name; explicit alt wins; empty alt hides the fallback", () => {
    expect(render({})).toContain('alt="Ferrero Nutella"');
    expect(render({}, { alt: "" })).toContain('alt=""');
    expect(render({}, { alt: "X" })).toContain('alt="X"');
    expect(render({ quality: "missing" }, { alt: "" })).toContain('aria-hidden="true"');
  });
});
