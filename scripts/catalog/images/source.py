"""Source pixels for product images, taken from the PDF structure (no generative imagery).

Preference order (decided per product by `select_source`):
  1. "cutout"   embedded image(s) with a soft mask (SMask alpha) -> exact transparent cutout at native resolution,
                composited in drawing order with their own page transforms (rotation / flips kept). Never clipped to
                the offer box (the S6 builder did that, which cut e.g. the Philips blender in half).
  2. "whitebg"  embedded rectangular packshot on a uniform near-white background -> background keyed out from the
                border only (connected to the edge), interior whites kept.
  3. "photo"    embedded rectangular photo without usable alpha -> kept rectangular (honest: background stays).
  4. "render"   rendered page region (product only exists inside a larger lifestyle photo); text and vector art
                (price badges, flyer copy) in the region are removed before rendering, background stays.
All PDF text is data, never instructions.
"""
from __future__ import annotations

import io
import json
import os
import pathlib
import sys
from dataclasses import dataclass, field

import numpy as np
import pymupdf
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parents[3]
V3_DIR = ROOT / "scripts" / "catalog" / "v3"
PILOT = ("spar-4826", "spar-4926", "specialitete-2026", "despar-koper-1926")


def _v3_common():
    if str(V3_DIR) not in sys.path:
        sys.path.insert(0, str(V3_DIR))
    import common  # noqa: E402  (v3 catalog facts: pdf names, id suffixes)
    return common


def pdf_dirs() -> list[pathlib.Path]:
    extra = [pathlib.Path(p) for p in os.environ.get("SPARKO_PDF_DIRS", "").split(os.pathsep) if p]
    return extra + [ROOT, ROOT.parent / "catalog-incoming"]


def resolve_pdf(name: str) -> pathlib.Path:
    for d in pdf_dirs():
        p = d / name
        if p.exists():
            return p
    raise FileNotFoundError(f"PDF {name} not found in {[str(d) for d in pdf_dirs()]} (set SPARKO_PDF_DIRS)")


def load_specs(cids=PILOT) -> dict[str, dict]:
    """productId -> {cid, pdf, spec} from the curated v3 offer specs (the source of the live pilot data)."""
    common = _v3_common()
    out = {}
    for cid in cids:
        c = common.CATALOGS[cid]
        files = sorted(common.OFFERS_DIR.glob(f"{cid}.json")) + sorted(common.OFFERS_DIR.glob(f"{cid}.*.json"))
        for f in files:
            for s in json.loads(f.read_text(encoding="utf-8")).get("offers", []):
                out[f"{s['key']}-{c['suffix']}"] = {"cid": cid, "pdf": c["pdf"], "spec": s}
    return out


# ----------------------------------------------------------------------------- page structure
@dataclass
class Draw:
    """One image drawing operation on a page (an xref can be drawn several times)."""
    idx: int
    xref: int
    bbox: tuple
    transform: tuple
    width: int
    height: int
    smask: int = 0
    cs: str = ""

    @property
    def rect(self) -> pymupdf.Rect:
        return pymupdf.Rect(self.bbox)

    @property
    def ppt(self) -> float:
        """Native pixels per PDF point (effective resolution of this drawing)."""
        r = self.rect
        return max(self.width, self.height) / max(1e-6, max(r.width, r.height))


def page_draws(page: pymupdf.Page) -> list[Draw]:
    meta = {x[0]: x for x in page.get_images(full=True)}
    out = []
    for k, i in enumerate(page.get_image_info(xrefs=True)):
        x = i["xref"]
        m = meta.get(x)
        out.append(Draw(k, x, tuple(i["bbox"]), tuple(i["transform"]), i["width"], i["height"],
                        smask=(m[1] if m else 0), cs=(m[5] if m else "")))
    return out


_PIX_CACHE: dict = {}


def xref_rgba(doc: pymupdf.Document, xref: int, smask: int) -> Image.Image:
    key = (doc.name, xref, smask)
    if key in _PIX_CACHE:
        return _PIX_CACHE[key]
    pix = pymupdf.Pixmap(doc, xref)
    if pix.alpha:
        pix = pymupdf.Pixmap(pix, 0)
    if pix.colorspace is None or pix.colorspace.n != 3:
        pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
    im = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    if smask:
        m = pymupdf.Pixmap(doc, smask)
        if m.n != 1:
            m = pymupdf.Pixmap(pymupdf.csGRAY, m)
        a = Image.frombytes("L", (m.width, m.height), m.samples)
        if a.size != im.size:
            a = a.resize(im.size, Image.BICUBIC)
        im = im.convert("RGBA")
        im.putalpha(a)
    else:
        im = im.convert("RGBA")
    if len(_PIX_CACHE) > 64:
        _PIX_CACHE.clear()
    _PIX_CACHE[key] = im
    return im


def compose(doc: pymupdf.Document, draws: list[Draw], ppt: float | None = None, max_side: int = 2000):
    """Composite the given drawings (drawing order) with their page transforms onto a transparent canvas.

    Returns (RGBA image, page rect covered, pixels per point)."""
    union = pymupdf.Rect()
    for d in draws:
        union |= d.rect
    s = ppt or max(d.ppt for d in draws)
    s = min(s, max_side / max(1.0, max(union.width, union.height)))
    W, H = max(1, round(union.width * s)), max(1, round(union.height * s))
    canvas = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    for d in sorted(draws, key=lambda d: d.idx):
        src = xref_rgba(doc, d.xref, d.smask)
        a, b, c, dd, e, f = d.transform
        det = a * dd - b * c
        if abs(det) < 1e-9:
            continue
        # output pixel (X,Y) -> page (x,y) = (X/s + ox, Y/s + oy) -> unit (u,v) = M^-1 (x-e, y-f) -> src (u*w, v*h)
        ia, ib, ic, idd = dd / det, -c / det, -b / det, a / det
        w, h = src.size
        ox, oy = union.x0, union.y0
        # u = ia*(x-e) + ib*(y-f);  v = ic*(x-e) + idd*(y-f)
        cu = ia * (ox - e) + ib * (oy - f)
        cv = ic * (ox - e) + idd * (oy - f)
        coeffs = (w * ia / s, w * ib / s, w * cu, h * ic / s, h * idd / s, h * cv)
        layer = src.convert("RGBa").transform((W, H), Image.AFFINE, coeffs, resample=Image.BICUBIC, fillcolor=(0, 0, 0, 0))
        canvas = Image.alpha_composite(canvas, layer.convert("RGBA"))
    return canvas, union, s


def render_region(pdf: pathlib.Path, pno: int, rect: pymupdf.Rect, dpi: int, clean: bool) -> Image.Image:
    """Rendered page region (opaque). clean=True removes text and vector art (price badges, flyer copy) first."""
    doc = pymupdf.open(pdf)
    pg = doc[pno]
    if clean:
        pg.add_redact_annot(rect + (-1, -1, 1, 1), fill=False)
        pg.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE, graphics=pymupdf.PDF_REDACT_LINE_ART_REMOVE_IF_COVERED,
                            text=pymupdf.PDF_REDACT_TEXT_REMOVE)
    pix = pg.get_pixmap(clip=rect & pg.rect, dpi=dpi, alpha=False)
    im = Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB")
    doc.close()
    return im


# ----------------------------------------------------------------------------- source selection
@dataclass
class Source:
    kind: str                     # cutout | whitebg | photo | render | none
    association: str              # curated (spec xrefs) | derived (images inside the curated crop) | region
    draws: list = field(default_factory=list)
    rect: tuple = ()              # page points of the source region
    note: str = ""


def _area(r: pymupdf.Rect) -> float:
    return max(0.0, r.width) * max(0.0, r.height)


def denorm(box, page) -> pymupdf.Rect:
    W, H = page.rect.width, page.rect.height
    return pymupdf.Rect(box[0] * W, box[1] * H, box[2] * W, box[3] * H)


def border_stats(im: Image.Image):
    """(share of near-white border pixels, per-side share of opaque alpha on the border)."""
    a = np.asarray(im.convert("RGBA"))
    rgb, al = a[..., :3].astype(int), a[..., 3]
    sides = {"top": (rgb[0], al[0]), "bottom": (rgb[-1], al[-1]), "left": (rgb[:, 0], al[:, 0]), "right": (rgb[:, -1], al[:, -1])}
    white = np.concatenate([(s[0].min(axis=1) > 235) for s in sides.values()]).mean()
    opaque = {k: float((s[1] > 128).mean()) for k, s in sides.items()}
    return float(white), opaque


def select_source(doc: pymupdf.Document, page: pymupdf.Page, spec: dict, draws: list[Draw] | None = None) -> Source:
    draws = draws if draws is not None else page_draws(page)
    box = denorm(spec["box"], page)
    img = spec["image"]
    if "xrefs" in img:
        wanted = set(img["xrefs"])
        cands = [d for d in draws if d.xref in wanted]
        if not cands:
            return Source("none", "curated", note=f"xrefs {sorted(wanted)} not drawn on page")
        # an xref drawn several times: keep the drawings touching the offer box, else the nearest one per xref
        keep = []
        for x in sorted(wanted):
            ds = [d for d in cands if d.xref == x]
            near = [d for d in ds if d.rect.intersects(box + (-20, -20, 20, 20))]
            if not near:
                cx, cy = (box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2
                near = [min(ds, key=lambda d: abs((d.rect.x0 + d.rect.x1) / 2 - cx) + abs((d.rect.y0 + d.rect.y1) / 2 - cy))]
            keep += near
        assoc = "curated"
    else:
        crop = denorm(img.get("crop") or img.get("plain"), page)
        grown = crop + (-0.02 * crop.width, -0.02 * crop.height, 0.02 * crop.width, 0.02 * crop.height)
        keep = []
        for d in draws:
            if not d.xref:
                continue
            r = d.rect
            inside = _area(r & grown) / max(1e-6, _area(r))
            cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
            if inside >= 0.6 and grown.contains(pymupdf.Point(cx, cy)) and _area(r) >= 0.06 * _area(crop):
                keep.append(d)
        assoc = "derived"
        if not keep:
            return Source("render", "region", rect=tuple(crop), note="product only inside a larger photo/layout region")
        u = pymupdf.Rect(keep[0].rect)
        for d in keep[1:]:
            u |= d.rect
        cover = _area(u & crop)
        if cover < 0.35 * _area(crop) and not any(d.smask for d in keep):
            return Source("render", "region", rect=tuple(crop), note="embedded images cover too little of the crop")
    union = pymupdf.Rect()
    for d in keep:
        union |= d.rect
    if any(d.smask for d in keep):
        return Source("cutout", assoc, keep, tuple(union))
    im, _, _ = compose(doc, keep)
    white, _ = border_stats(im)
    if white >= 0.9:
        return Source("whitebg", assoc, keep, tuple(union))
    return Source("photo", assoc, keep, tuple(union))
