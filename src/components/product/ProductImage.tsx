"use client";
import { useState } from "react";
import type { Product } from "@/lib/types";
import styles from "./ProductImage.module.css";

/** Measured CSS display width per call site (px) -> `sizes`. thumb: ItemPanel row; row: SavedRow; carousel/card: ProductTile; mini: ProductMiniCard. */
export const PRODUCT_IMAGE_SIZES = {
  thumb: "48px",
  row: "64px",
  carousel: "96px",
  card: "160px",
  mini: "96px",
} as const;

export type ProductImageSize = keyof typeof PRODUCT_IMAGE_SIZES;

type Props = {
  product: Pick<Product, "name" | "brand" | "image">;
  size: ProductImageSize;
  className?: string;
  loading?: "eager" | "lazy";
  /** Default: brand + name. Pass "" when the surrounding control already carries the label (decorative image). */
  alt?: string;
};

/** The one place a product image is rendered: square white box, object-fit contain, srcset from variants, neutral fallback for needs_review / missing / load error. */
export function ProductImage({ product, size, className, loading = "lazy", alt }: Props) {
  const { image } = product;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const quality = image.quality ?? "acceptable_source";
  const text = alt ?? `${product.brand ? product.brand + " " : ""}${product.name}`;
  const rootClass = `${styles.root}${className ? ` ${className}` : ""}`;

  if (quality === "needs_review" || quality === "missing" || failedSrc === image.src) {
    return (
      <span className={`${rootClass} ${styles.fallback}`} data-quality={quality === "needs_review" || quality === "missing" ? quality : "error"} {...(text ? { role: "img", "aria-label": text } : { "aria-hidden": true })}>
        <svg viewBox="0 0 48 48" width="50%" height="50%" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
          <path d="M24 5 41 14v20L24 43 7 34V14z" />
          <path d="M7 14l17 9 17-9M24 23v20" />
        </svg>
      </span>
    );
  }

  const variants = image.variants ?? [];
  const srcSet = variants.length > 0 ? variants.map((v) => `${v.src} ${v.width}w`).join(", ") : undefined;
  const dims = variants.find((v) => v.src === image.src) ?? image;
  return (
    <span className={rootClass} data-quality={quality}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className={styles.img}
        src={image.src}
        srcSet={srcSet}
        sizes={srcSet ? PRODUCT_IMAGE_SIZES[size] : undefined}
        width={dims.width}
        height={dims.height}
        alt={text}
        loading={loading}
        decoding="async"
        draggable={false}
        onError={() => setFailedSrc(image.src)}
      />
    </span>
  );
}
