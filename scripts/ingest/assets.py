"""Deterministic catalog assets for `ingest` (pages, thumbs, cover, product images). Local only, no network.

  python scripts/ingest/assets.py pages <pdf> <outDir> [--jobs N]
      -> <outDir>/pages/page-NN.webp (1400 px wide, q78), thumbs/page-NN.webp (240 px, q72), cover.webp (720 px, q80),
         katalog.pdf (byte copy) and manifest.json {renderVersion, pdfSha256, files: {rel: {w,h,sha256}}}.
         Same parameters as scripts/catalog/render_pages_v3.py, so new catalogs look like the existing ones.
  python scripts/ingest/assets.py products <jobs.json> [--jobs N]
      jobs.json: {"pdf": path|null, "crops": dir|null, "items": [{"out", "contentHash"|null, "pageIndex", "bbox"|null}]}
      -> one WebP per item (max 400 px long side, q86, as build_catalog_v2 trim_resize) and a JSON result on stdout:
         {"results": [{"out", "width", "height", "sha256", "quality", "method"}]}
         quality: acceptable_source (packshot crop) | needs_review (offer-box fallback, near-blank, or a crop under
         64 px / flatter than 1:3, i.e. a banner or badge) | missing (placeholder)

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


def _product(args):
    from PIL import Image

    pdf, crops, item = args
    out = item["out"]
    img, method, quality = None, "none", "missing"
    h = item.get("contentHash")
    if crops and isinstance(h, str) and HEX64.match(h):
        p = os.path.join(crops, h + ".png")
        if os.path.isfile(p):
            img = Image.open(p)
            img.load()
            method, quality = "packshot_crop", "acceptable_source"
    if img is None and pdf and item.get("bbox"):
        import pymupdf

        doc = pymupdf.open(pdf)
        page = doc[int(item["pageIndex"])]
        x0, y0, x1, y1 = (float(v) for v in item["bbox"])
        W, H = page.rect.width, page.rect.height
        clip = pymupdf.Rect(max(0, x0), max(0, y0), min(W, x1), min(H, y1))
        if not clip.is_empty and clip.width >= 2 and clip.height >= 2:
            pymupdf.TOOLS.store_shrink(100)
            pix = page.get_pixmap(clip=clip, dpi=150, alpha=False, annots=False)
            img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            method, quality = "offer_box_crop", "needs_review"
    if img is None:
        img = Image.new("RGB", (PRODUCT_MAX, PRODUCT_MAX), (255, 255, 255))
    elif img.mode == "RGBA":
        bb = img.getchannel("A").point(lambda v: 255 if v > 8 else 0).getbbox()
        if bb:
            img = img.crop(bb)
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGB")
    img.thumbnail((PRODUCT_MAX, PRODUCT_MAX), Image.LANCZOS)
    std = round(_luma_std(img), 2)
    if quality == "acceptable_source" and std < 6:
        quality = "needs_review"  # near-blank crop
    short, long_ = min(img.width, img.height), max(img.width, img.height)
    if quality == "acceptable_source" and (short < MIN_PACKSHOT_SIDE or long_ > MAX_PACKSHOT_ASPECT * short):
        # a logo strip or price badge, not a pack (S7 demo: 83x16 "PREMIUM" banner, 175x48 price badge)
        quality = "needs_review"
    data = _webp(img, 86)
    _write_atomic(out, data)
    return {"out": out, "width": img.width, "height": img.height, "sha256": _sha(data), "quality": quality,
            "method": method, "lumaStd": std}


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
