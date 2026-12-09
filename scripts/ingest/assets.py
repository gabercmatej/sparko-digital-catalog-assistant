"""Deterministic catalog assets for `ingest` (pages, thumbs, cover, product images). Local only, no network.

  python scripts/ingest/assets.py pages <pdf> <outDir> [--jobs N]
      -> <outDir>/pages/page-NN.webp (1400 px wide, q78), thumbs/page-NN.webp (240 px, q72), cover.webp (720 px, q80),
         katalog.pdf (byte copy) and manifest.json {renderVersion, pdfSha256, files: {rel: {w,h,sha256}}}.
         Same parameters as scripts/catalog/render_pages_v3.py, so new catalogs look like the existing ones.
  python scripts/ingest/assets.py products <jobs.json> [--jobs N]
      jobs.json: {"pdf": path|null, "crops": dir|null,
                  "items": [{"out", "contentHash"|null, "pageIndex", "bbox"|null, "packshotBbox"|null}]}
      -> one WebP per item (max 400 px long side, q86) and a JSON result on stdout:
         {"results": [{"out", "width", "height", "sha256", "quality", "method", "lumaStd", "selected", "candidates"}]}
         Candidates, tried in this order, each recorded with its source and pixel sha256 (canonical RGBA PNG):
           1. embedded   the PDF's own image drawn at the packshot rect (soft mask kept; white background keyed)
           2. mask       the printed packshot with its near-white border background keyed out
           3. page_crop  the printed packshot as rendered (rectangular)
           4. offer_box  the whole offer box (never acceptable by itself)
         The first candidate without a rejection gives acceptable_source (never more: verified_clean needs a human
         review). None acceptable -> needs_review (first candidate image kept for reviewers) or missing (white
         placeholder). Rejections: empty, banner (under 64 px / flatter than 1:3), near_blank, low_res, edge_contact,
         page_clipped, opaque_background, background_not_white, differs_from_print, no_embedded_match.
         No generative fill, no inpainting, no network, no model.

Exit codes: 0 ok, 2 input error, 3 internal error. Every output is written atomically (tmp + rename).
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sys
from concurrent.futures import ProcessPoolExecutor

RENDER_VERSION = "ingest-assets/1"
PAGE_W, THUMB_W, COVER_W = 1400, 240, 720
PRODUCT_MAX = 400
# A packshot crop smaller or flatter than this is a banner/badge, not a product: kept, but flagged needs_review.
MIN_PACKSHOT_SIDE = 64
MAX_PACKSHOT_ASPECT = 3.0
HEX64 = re.compile(r"^[0-9a-f]{64}$")
# Candidate checks (same thresholds as scripts/catalog/images: build.py LOW_RES / EDGE_CONTACT, normalize.py ALPHA_TRIM).
CATALOG_IMAGES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "catalog", "images")
MIN_LUMA_STD = 6.0       # flatter than this is a near-blank crop
LOW_RES = 120            # visible content under 120 px on its long side
EDGE_CONTACT = 0.10      # a cutout whose opaque pixels cover >10 % of a border side was clipped by the PDF
ALPHA_TRIM = 10
WHITE_BORDER = 0.90      # share of near-white border pixels needed before keying the background out
KEY_TOL = 18
MATCH_IOU = 0.90         # the embedded draw must sit on the extractor's packshot rect
PRINT_DIFF = 24.0        # embedded pixels vs printed page region (0-255): above -> clipped / overprinted
EMBED_MAX_SIDE = 1200
CROP_DPI = 200


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _write_atomic(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp-{os.getpid()}"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, path)


# Untrusted-input bound: SPAR leaflets have 4-100 pages; anything far beyond is refused before rendering.
MAX_PAGES = int(os.environ.get("SPARKO_MAX_PDF_PAGES", "400"))


def _webp(img, quality: int) -> bytes:
    buf = io.BytesIO()
    img.save(buf, "WEBP", quality=quality, method=6)
    return buf.getvalue()


def _render_range(args):
    import pymupdf
    from PIL import Image

    pdf, out, indices = args
    doc = pymupdf.open(pdf)
    res = {}
    for i in indices:
        pymupdf.TOOLS.store_shrink(100)  # renders independent of earlier pages (deterministic bytes)
        page = doc[i]
        zoom = (PAGE_W * 2) / page.rect.width
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False, annots=False)
        img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        sizes = [("pages", PAGE_W, 78), ("thumbs", THUMB_W, 72)] + ([("cover", COVER_W, 80)] if i == 0 else [])
        for kind, w, q in sizes:
            h = round(img.height * w / img.width)
            data = _webp(img.resize((w, h), Image.LANCZOS), q)
            rel = "cover.webp" if kind == "cover" else f"{kind}/page-{i + 1:02d}.webp"
            _write_atomic(os.path.join(out, rel), data)
            res[rel] = {"w": w, "h": h, "sha256": _sha(data)}
    return res


def cmd_pages(pdf: str, out: str, jobs: int) -> int:
    import pymupdf

    with open(pdf, "rb") as fh:
        pdf_bytes = fh.read()
    sha = _sha(pdf_bytes)
    man_path = os.path.join(out, "manifest.json")
    if os.path.isfile(man_path):
        try:
            man = json.load(open(man_path, encoding="utf-8"))
            if man.get("pdfSha256") == sha and man.get("renderVersion") == RENDER_VERSION and man.get("complete") and all(
                os.path.isfile(os.path.join(out, rel)) for rel in man["files"]
            ):
                print(json.dumps({"cached": True, "pages": man["pages"]}))
                return 0
        except (OSError, ValueError, KeyError):
            pass
    n = pymupdf.open(stream=pdf_bytes, filetype="pdf").page_count
    if n < 1:
        print("input error: PDF has no pages", file=sys.stderr)
        return 2
    if n > MAX_PAGES:
        print(f"input error: PDF has {n} pages (limit {MAX_PAGES}); not a leaflet, refusing to render", file=sys.stderr)
        return 2
    jobs = max(1, min(jobs, n))
    chunks = [list(range(k, n, jobs)) for k in range(jobs)]
    files = {}
    if jobs == 1:
        files.update(_render_range((pdf, out, chunks[0])))
    else:
        with ProcessPoolExecutor(max_workers=jobs) as ex:
            for r in ex.map(_render_range, [(pdf, out, c) for c in chunks]):
                files.update(r)
    _write_atomic(os.path.join(out, "katalog.pdf"), pdf_bytes)
    files["katalog.pdf"] = {"w": None, "h": None, "sha256": sha}
    man = {"renderVersion": RENDER_VERSION, "pdfSha256": sha, "pages": n, "complete": True,
           "files": dict(sorted(files.items()))}
    _write_atomic(man_path, (json.dumps(man, indent=1, sort_keys=True) + "\n").encode("utf-8"))
    print(json.dumps({"cached": False, "pages": n}))
    return 0


def _luma_std(img) -> float:
    from PIL import ImageStat

    return ImageStat.Stat(img.convert("L")).stddev[0]


def _img_sha(img) -> str:
    """Pixel identity of a candidate: sha256 of its canonical RGBA PNG (same encoding as images/recover.py sha)."""
    buf = io.BytesIO()
    img.convert("RGBA").save(buf, "PNG", optimize=False, compress_level=6)
    return _sha(buf.getvalue())


def _content(img):
    """Image trimmed to its visible (alpha > ALPHA_TRIM) content; None when nothing is visible."""
    if img.mode != "RGBA":
        return img
    bb = img.getchannel("A").point(lambda v: 255 if v > ALPHA_TRIM else 0).getbbox()
    return img.crop(bb) if bb else None


def _shape_checks(img) -> list[str]:
    """Rejections every candidate shares: empty, a banner/badge shape, or near-blank pixels."""
    c = _content(img)
    if c is None or c.width < 2 or c.height < 2:
        return ["empty"]
    out = []
    short, long_ = min(c.size), max(c.size)
    if short < MIN_PACKSHOT_SIDE or long_ > MAX_PACKSHOT_ASPECT * short:
        out.append("banner")  # a logo strip or price badge, not a pack (S7 demo: 83x16 banner, 175x48 badge)
    if _luma_std(c.convert("RGB") if c.mode != "RGBA" else _on_white(c)) < MIN_LUMA_STD:
        out.append("near_blank")
    return out


def _on_white(img):
    from PIL import Image

    bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
    return Image.alpha_composite(bg, img.convert("RGBA")).convert("RGB")


def _border(img):
    """(share of near-white border pixels, {side: share of opaque border pixels}) as images/source.py border_stats."""
    import numpy as np

    a = np.asarray(img.convert("RGBA"))
    rgb, al = a[..., :3].astype(int), a[..., 3]
    sides = {"top": (rgb[0], al[0]), "bottom": (rgb[-1], al[-1]), "left": (rgb[:, 0], al[:, 0]), "right": (rgb[:, -1], al[:, -1])}
    white = float(np.concatenate([(v[0].min(axis=1) > 235) for v in sides.values()]).mean())
    return white, {k: float((v[1] > 128).mean()) for k, v in sides.items()}


def _key_white(img, tol: int = KEY_TOL):
    """Near-white background connected to the border -> transparent, interior whites kept (images/normalize.py)."""
    import cv2
    import numpy as np
    from PIL import Image

    rgb = np.asarray(img.convert("RGB"))
    near = (rgb.min(axis=2) >= 255 - tol).astype(np.uint8)
    _, lab = cv2.connectedComponents(near, connectivity=4)
    edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    bg = np.isin(lab, list(edge)) & (near == 1)
    alpha = cv2.GaussianBlur(np.where(bg, 0, 255).astype(np.uint8), (3, 3), 0)
    if img.mode == "RGBA":
        alpha = np.minimum(alpha, np.asarray(img.getchannel("A"))).astype(np.uint8)
    out = img.convert("RGBA")
    out.putalpha(Image.fromarray(alpha))
    return out


def _edge_contact(img) -> list[str]:
    _, opaque = _border(img)
    touched = [k for k, v in opaque.items() if v > EDGE_CONTACT]
    return ["edge_contact:" + "/".join(touched)] if touched else []


def _iou(a, b) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0.0


def _render(page, rect, dpi: int):
    import pymupdf
    from PIL import Image

    clip = pymupdf.Rect(rect) & page.rect
    if clip.is_empty or clip.width < 2 or clip.height < 2:
        return None
    pymupdf.TOOLS.store_shrink(100)
    pix = page.get_pixmap(clip=clip, dpi=dpi, alpha=False, annots=False)
    return Image.frombytes("RGB", (pix.width, pix.height), pix.samples)


def _print_diff(cand, printed) -> float:
    """Mean absolute grey difference (0-255) between a candidate on white and the printed page region, at 64x64."""
    from PIL import Image, ImageChops, ImageStat

    a = _on_white(cand).convert("L").resize((64, 64), Image.BILINEAR)
    b = printed.convert("L").resize((64, 64), Image.BILINEAR)
    return ImageStat.Stat(ImageChops.difference(a, b)).mean[0]


def _embedded(doc, page, pb):
    """Candidate 1: the embedded PDF image drawn at the packshot rect (its own pixels + soft mask, page transform)."""
    import pymupdf

    if CATALOG_IMAGES not in sys.path:
        sys.path.insert(0, CATALOG_IMAGES)
    import source as S  # scripts/catalog/images/source.py: page_draws + compose (no network, no model)

    draws = S.page_draws(page)
    best = max(draws, key=lambda d: _iou(d.bbox, pb), default=None)
    if best is None or _iou(best.bbox, pb) < MATCH_IOU:
        return {"source": "embedded:no image drawn at the packshot rect", "rejected": ["no_embedded_match"]}, None
    where = f"@p{page.number}[" + ",".join(f"{v:.1f}" for v in best.bbox) + "]"
    if best.xref <= 0:
        # pymupdf reports xref 0 for an inline image (BI..ID..EI) or one it cannot map to an object: there are no
        # own pixels to read, so this candidate is unavailable and the printed packshot (mask / page crop) decides
        return {"source": f"embedded:no xref{where}", "rejected": ["embedded_no_xref"]}, None
    src = f"embedded:xref={best.xref}{f',smask={best.smask}' if best.smask else ''}{where}"
    rej = []
    r = pymupdf.Rect(best.bbox)
    if not (page.rect + (-1, -1, 1, 1)).contains(r):
        rej.append("page_clipped")  # part of the picture lies outside the printed page
    try:
        img, _, _ = S.compose(doc, [best], max_side=EMBED_MAX_SIDE)
    except (ValueError, RuntimeError, OSError) as exc:
        # an unreadable image object fails this one candidate, never the whole batch
        return {"source": src, "rejected": [f"embedded_unreadable:{type(exc).__name__}"]}, None
    if best.smask:
        rej += _edge_contact(img)
    else:
        white, _ = _border(img)
        if white < WHITE_BORDER:
            rej.append("opaque_background")  # rectangular photo: not a clean asset, the page crop decides
        else:
            img = _key_white(img)
    c = _content(img)
    if c is not None and max(c.size) < LOW_RES:
        rej.append("low_res")
    rej += _shape_checks(img)
    printed = _render(page, r, 100)
    if printed is not None and "empty" not in rej:
        diff = _print_diff(img, printed)
        if diff > PRINT_DIFF:
            rej.append(f"differs_from_print:{diff:.1f}")  # clipped, overprinted or not the visible picture
    return {"source": src, "rejected": rej}, img


def _mask(base, where: str):
    """Candidate 2: the printed packshot with its white background keyed out from the border."""
    white, _ = _border(base)
    if white < WHITE_BORDER:
        return {"source": f"mask:keywhite(tol={KEY_TOL}):{where}", "rejected": [f"background_not_white:{white:.2f}"]}, None
    img = _key_white(base)
    rej = _edge_contact(img)
    c = _content(img)
    if c is not None and max(c.size) < LOW_RES:
        rej.append("low_res")
    rej += _shape_checks(img)
    return {"source": f"mask:keywhite(tol={KEY_TOL}):{where}", "rejected": rej}, img


def _product(args):
    """One product image: try embedded -> mask -> page_crop -> offer_box, record every candidate, use the first
    acceptable one (acceptable_source at most). No acceptable candidate -> needs_review (or missing), never a guess."""
    from PIL import Image

    pdf, crops, item = args
    out = item["out"]
    cands, imgs = [], []

    def add(method, rec, img):
        rec = {"method": method, "source": rec["source"], "sha256": _img_sha(img) if img is not None else None,
               **({"width": img.width, "height": img.height} if img is not None else {}),
               "accepted": img is not None and not rec["rejected"], "rejected": rec["rejected"]}
        cands.append(rec)
        imgs.append(img)
        return rec["accepted"]

    doc = page = None
    if pdf and os.path.isfile(pdf) and (item.get("packshotBbox") or item.get("bbox")):
        import pymupdf

        doc = pymupdf.open(pdf)
        k = int(item.get("pageIndex", -1))
        page = doc[k] if 0 <= k < doc.page_count else None
    pb = item.get("packshotBbox")
    pb = [float(v) for v in pb] if isinstance(pb, list) and len(pb) == 4 else None
    h = item.get("contentHash")
    crop_path = os.path.join(crops, h + ".png") if crops and isinstance(h, str) and HEX64.match(h) else None
    crop = None
    if crop_path and os.path.isfile(crop_path):
        crop = Image.open(crop_path)
        crop.load()
        crop_where = f"crops/{h}.png"
    elif page is not None and pb:
        crop = _render(page, pb, CROP_DPI)
        crop_where = f"render@p{page.number}[" + ",".join(f"{v:.1f}" for v in pb) + f"]@{CROP_DPI}dpi"

    done = False
    if page is not None and pb:
        done = add("embedded", *_embedded(doc, page, pb))
    else:
        add("embedded", {"source": "embedded:no packshot rect", "rejected": ["no_packshot_rect"]}, None)
    # the printed rect differs from the PDF's own picture: something is printed over it or it is clipped, so a
    # crop of the print would carry that defect too
    overprint = ["overprinted_or_clipped"] if any(r.startswith("differs_from_print") for r in cands[0]["rejected"]) else []
    if not done:
        if crop is not None:
            rec, img = _mask(crop, crop_where)
            done = add("mask", {**rec, "rejected": rec["rejected"] + (overprint if img is not None else [])}, img)
        else:
            add("mask", {"source": "mask:no printed packshot", "rejected": ["no_packshot"]}, None)
    if not done:
        if crop is not None:
            done = add("page_crop", {"source": f"page_crop:{crop_where}", "rejected": _shape_checks(crop) + overprint}, crop)
        else:
            add("page_crop", {"source": "page_crop:no printed packshot", "rejected": ["no_packshot"]}, None)
    if not done and page is not None and item.get("bbox"):
        box = [float(v) for v in item["bbox"]]
        img = _render(page, box, 150)
        add("offer_box", {"source": f"offer_box:p{page.number}[" + ",".join(f"{v:.1f}" for v in box) + "]@150dpi",
                          "rejected": ["offer_box_needs_review"]}, img)

    sel = next((i for i, c in enumerate(cands) if c["accepted"]), None)
    if sel is not None:
        img, quality = imgs[sel], "acceptable_source"
    else:
        # nothing acceptable: keep the first image a reviewer can look at (shown as a placeholder in the app)
        sel = next((i for i, im in enumerate(imgs) if im is not None), None)
        img, quality = (imgs[sel], "needs_review") if sel is not None else (None, "missing")
    if img is None:
        img = Image.new("RGB", (PRODUCT_MAX, PRODUCT_MAX), (255, 255, 255))
    else:
        img = _content(img) or img
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    img = img.copy()
    img.thumbnail((PRODUCT_MAX, PRODUCT_MAX), Image.LANCZOS)
    std = round(_luma_std(img), 2)
    data = _webp(img, 86)
    _write_atomic(out, data)
    method = cands[sel]["method"] if sel is not None else "none"
    return {"out": out, "width": img.width, "height": img.height, "sha256": _sha(data), "quality": quality,
            "method": method, "lumaStd": std, "selected": method if quality == "acceptable_source" else None,
            "candidates": cands}


def cmd_products(jobs_file: str, jobs: int) -> int:
    spec = json.load(open(jobs_file, encoding="utf-8"))
    items = spec.get("items") or []
    args = [(spec.get("pdf"), spec.get("crops"), it) for it in items]
    if not args:
        print(json.dumps({"results": []}))
        return 0
    if jobs <= 1 or len(args) < 8:
        results = [_product(a) for a in args]
    else:
        with ProcessPoolExecutor(max_workers=jobs) as ex:
            results = list(ex.map(_product, args, chunksize=8))
    print(json.dumps({"results": results}))
    return 0


def main(argv):
    jobs = 1
    if "--jobs" in argv:
        k = argv.index("--jobs")
        jobs = max(1, int(argv[k + 1]))
        argv = argv[:k] + argv[k + 2:]
    try:
        if len(argv) == 3 and argv[0] == "pages":
            return cmd_pages(argv[1], argv[2], jobs)
        if len(argv) == 2 and argv[0] == "products":
            return cmd_products(argv[1], jobs)
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"input error: {exc}", file=sys.stderr)
        return 2
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception as exc:  # noqa: BLE001
        print(f"internal error: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(3)
