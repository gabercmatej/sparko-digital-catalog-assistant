"""Content-hashed packshots and vision crops.

The packshot is the largest embedded image that overlaps or sits next to the
offer group. It is rendered as a page clip (so masks/transparency look as
printed) at a fixed resolution; the PNG bytes are hashed and stored once as
crops/<sha256>.png. Rendering is deterministic for a given PDF + PyMuPDF.
"""
from __future__ import annotations

import os

import pymupdf

from .util import area, box_gap, inter, rbox, sha256_bytes, write_atomic_bytes

DPI = 110
MAX_GAP = 40.0


def pick_image(facts, group_bbox, taken):
    W, H = facts["size"]
    best = None
    for im in facts["images"]:
        b = im["bbox"]
        a = area(b)
        if a < 400 or a > 0.5 * W * H:
            continue
        key = tuple(b)
        if key in taken:
            continue
        g = box_gap(b, group_bbox)
        if g > MAX_GAP:
            continue
        ov = inter(b, group_bbox) / a
        score = (-ov, g, -a, b[1], b[0])
        if best is None or score < best[0]:
            best = (score, b)
    return best[1] if best else None


def render_crop(page, bbox, crops_dir, dpi=DPI):
    W, H = page.rect.width, page.rect.height
    clip = pymupdf.Rect(max(0, bbox[0]), max(0, bbox[1]), min(W, bbox[2]), min(H, bbox[3]))
    if clip.is_empty or clip.width < 2 or clip.height < 2:
        return None
    pix = page.get_pixmap(clip=clip, dpi=dpi, alpha=False, annots=False)
    data = pix.tobytes("png")
    h = sha256_bytes(data)
    path = os.path.join(crops_dir, h + ".png")
    if not os.path.exists(path):
        write_atomic_bytes(path, data)
    return h


def packshot(page, facts, group_bbox, crops_dir, taken):
    b = pick_image(facts, group_bbox, taken)
    if b is None:
        return {"method": "none", "bbox": None, "contentHash": None}
    taken.add(tuple(b))
    h = render_crop(page, b, crops_dir)
    if h is None:
        return {"method": "none", "bbox": None, "contentHash": None}
    return {"method": "embedded_image", "bbox": rbox(b), "contentHash": h}
