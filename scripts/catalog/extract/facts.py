"""S0 intake + S1 page facts.

S1 turns one PDF page into plain, JSON-serialisable facts: text spans (with font,
size, colour, direction, opacity), text lines, filled rectangles and image boxes.
Coordinates are PDF points with a top-left origin, rounded to 0.1 pt. Span text
is untrusted data: it is copied, never interpreted.
"""
from __future__ import annotations

import pymupdf

from .util import clean_text, nfc, r1, rbox, sha256_file

# get_text("dict") without images; keep whitespace and ligatures as printed.
_TEXT_FLAGS = (pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_PRESERVE_LIGATURES
               | pymupdf.TEXT_MEDIABOX_CLIP)


def intake(pdf_path: str) -> dict:
    """S0: hash and basic metadata. Raises ValueError for unreadable input."""
    sha = sha256_file(pdf_path)
    try:
        doc = pymupdf.open(pdf_path)
    except Exception as exc:  # noqa: BLE001 - surfaced as input error
        raise ValueError(f"cannot open PDF: {exc}") from exc
    if not doc.is_pdf or doc.page_count == 0:
        raise ValueError("not a PDF or no pages")
    if doc.needs_pass:
        raise ValueError("encrypted PDF")
    return {"pdfSha256": sha, "pages": doc.page_count, "doc": doc}


def _hex(c) -> str:
    if isinstance(c, int):
        return "#%06x" % c
    if isinstance(c, (list, tuple)) and len(c) >= 3:
        return "#%02x%02x%02x" % tuple(int(round(max(0.0, min(1.0, v)) * 255)) for v in c[:3])
    return None


GLYPH_MIN_ITEMS = 30   # path items for a filled path to count as outlined lettering
GLYPH_MIN_H = 5.0      # pt; lower lettering is not a legible mark (rules, hairline ornaments)
GLYPH_MAX_H = 14.0     # pt; one line of small print


def page_facts(page) -> dict:
    """Return S1 facts for one page."""
    W, H = page.rect.width, page.rect.height
    spans, lines = [], []
    d = page.get_text("dict", flags=_TEXT_FLAGS, sort=False)
    for b_i, block in enumerate(d.get("blocks", [])):
        if block.get("type") != 0:
            continue
        for l_i, line in enumerate(block.get("lines", [])):
            ldir = line.get("dir", (1.0, 0.0))
            line_span_ids = []
            for span in line.get("spans", []):
                raw = nfc(span.get("text", ""))
                if not raw.strip():
                    continue
                bb = span["bbox"]
                if bb[2] < 0 or bb[3] < 0 or bb[0] > W or bb[1] > H:
                    continue
                sid = len(spans)
                font = span.get("font", "")
                flags = span.get("flags", 0)
                spans.append({
                    "id": sid,
                    "text": raw,
                    "bbox": rbox(bb),
                    "origin": [r1(span["origin"][0]), r1(span["origin"][1])],
                    "size": r1(span.get("size", 0.0)),
                    "font": font,
                    "bold": bool(flags & 16) or any(k in font.lower() for k in ("bold", "black", "heavy", "-b", "extrabold")),
                    "color": _hex(span.get("color", 0)),
                    "alpha": int(span.get("alpha", 255)),
                    "dir": [round(ldir[0], 3) + 0.0, round(ldir[1], 3) + 0.0],
                    "line": len(lines),
                })
                line_span_ids.append(sid)
            if line_span_ids:
                lb = line["bbox"]
                lines.append({
                    "id": len(lines),
                    "block": b_i,
                    "spanIds": line_span_ids,
                    "bbox": rbox(lb),
                    "dir": [round(ldir[0], 3) + 0.0, round(ldir[1], 3) + 0.0],
                    "text": clean_text("".join(spans[s]["text"] for s in line_span_ids)),
                })
    rects, strokes, glyph_art = [], [], []
    for dr in page.get_drawings():
        # thin line work (strike-through evidence): straight "l" items and
        # thin rectangles, stroked or filled. Kept separate from rects.
        # Only short paths (<= 4 items): strike lines are single segments, while
        # vector artwork has many items and would bloat the facts.
        for it in (dr.get("items", []) if len(dr.get("items", [])) <= 4 else []):
            if not it:
                continue
            if it[0] == "l":
                p, q = it[1], it[2]
                if abs(p.x - q.x) + abs(p.y - q.y) >= 4:
                    strokes.append([r1(p.x), r1(p.y), r1(q.x), r1(q.y)])
            elif it[0] == "re":
                rr = it[1]
                if rr.width >= 4 and 0 < rr.height <= 3:
                    ym = (rr.y0 + rr.y1) / 2
                    strokes.append([r1(rr.x0), r1(ym), r1(rr.x1), r1(ym)])
        fill = dr.get("fill")
        if fill is None:
            continue
        r = dr.get("rect")
        if r is None:
            continue
        w, h = r.width, r.height
        # 1.4.0: outlined (vector) text. A single filled path with many items, one text
        # line high and at least twice as wide, is lettering drawn as curves (e.g. a
        # "s SPAR plus kartico" mark inside a percent badge). It cannot be read without
        # OCR, so it is kept as a fact that blocks inferences from "no mark printed".
        if len(dr.get("items", [])) >= GLYPH_MIN_ITEMS and GLYPH_MIN_H <= h <= GLYPH_MAX_H and w >= 2 * h:
            glyph_art.append(rbox([r.x0, r.y0, r.x1, r.y1]))
        if w < 8 or h < 8 or (w > W * 0.95 and h > H * 0.95):
            continue
        # only closed rectangular-ish paths matter for tiles/badges
        rects.append({
            "bbox": rbox([r.x0, r.y0, r.x1, r.y1]),
            "fill": _hex(fill),
            "opacity": round(float(dr.get("fill_opacity") or 1.0), 2),
            "items": len(dr.get("items", [])),
        })
    # outlined text that duplicates a native span of similar height is not hidden text
    span_boxes = [sp["bbox"] for sp in spans]
    glyph_art = [g for g in glyph_art if not any(
        b[0] <= (g[0] + g[2]) / 2 <= b[2] and b[1] <= (g[1] + g[3]) / 2 <= b[3]
        and (b[3] - b[1]) <= 2.5 * (g[3] - g[1]) for b in span_boxes)]
    images = []
    for im in page.get_image_info(xrefs=True):
        bb = im["bbox"]
        if bb[2] - bb[0] < 4 or bb[3] - bb[1] < 4:
            continue
        images.append({"bbox": rbox(bb), "xref": int(im.get("xref") or 0),
                       "w": int(im.get("width") or 0), "h": int(im.get("height") or 0)})
    label = None
    try:
        label = page.get_label() or None
    except Exception:  # noqa: BLE001
        label = None
    return {"size": [r1(W), r1(H)], "label": label, "spans": spans, "lines": lines,
            "rects": rects, "strokes": strokes, "images": images, "glyphArt": glyph_art}
