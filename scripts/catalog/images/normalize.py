"""Canonical normalized product image (docs/catalog/images.md, "Visual standard").

Square canvas, transparent background (shown on white by <ProductImage>), whole product, centred, aspect ratio kept,
safe padding PAD on every side (content longest side = (1 - 2*PAD) * canvas), never cropped, never stretched.
Rectangular sources (photo / render) are fitted the same way (they keep their own background inside their rectangle).
"""
from __future__ import annotations

import numpy as np
from PIL import Image

PAD = 0.10                 # 10 % safe padding per side (spec range 8-12 %)
ALPHA_TRIM = 10            # alpha <= this counts as empty when trimming
SIZES = (160, 320, 640)    # responsive WebP exports (chosen by measurement, see images.md)
MAX_UPSCALE = 2.0          # a size is exported only if content upscale <= this (no over-enlarged blur)
WEBP_QUALITY = 82


def alpha_bbox(im: Image.Image, thr: int = ALPHA_TRIM):
    a = np.asarray(im.getchannel("A"))
    ys, xs = np.nonzero(a > thr)
    if not len(xs):
        return None
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def trim(im: Image.Image) -> Image.Image | None:
    bb = alpha_bbox(im)
    return im.crop(bb) if bb else None


def key_white_border(im: Image.Image, tol: int = 18) -> Image.Image:
    """Near-white background connected to the image border -> transparent (interior whites kept), soft 1 px edge."""
    import cv2
    rgb = np.asarray(im.convert("RGB"))
    near = (rgb.min(axis=2) >= 255 - tol).astype(np.uint8)
    n, lab = cv2.connectedComponents(near, connectivity=4)
    edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    bg = np.isin(lab, list(edge)) & (near == 1)
    alpha = np.where(bg, 0, 255).astype(np.uint8)
    alpha = cv2.GaussianBlur(alpha, (3, 3), 0)
    alpha = np.minimum(alpha, np.asarray(im.getchannel("A")) if im.mode == "RGBA" else 255).astype(np.uint8)
    out = im.convert("RGBA")
    out.putalpha(Image.fromarray(alpha))
    return out


def fit_square(content: Image.Image, size: int) -> Image.Image:
    """Content (already trimmed) fitted into a size x size transparent canvas with PAD safe padding, centred."""
    inner = size * (1 - 2 * PAD)
    w, h = content.size
    k = inner / max(w, h)
    nw, nh = max(1, round(w * k)), max(1, round(h * k))
    scaled = content.convert("RGBa").resize((nw, nh), Image.LANCZOS).convert("RGBA")
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(scaled, ((size - nw) // 2, (size - nh) // 2))
    return canvas


def export_sizes(content_max_side: int) -> list[int]:
    """Sizes whose content upscale stays <= MAX_UPSCALE; the smallest size is always exported."""
    ok = [s for s in SIZES if s * (1 - 2 * PAD) <= content_max_side * MAX_UPSCALE]
    return ok or [SIZES[0]]
