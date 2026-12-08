"""Pilot image build: versioned normalized assets + source crops + manifest (never rewrites existing assets).

  python -m scripts.catalog.images build [--catalogs a,b] [--only pid,pid] [--out-manifest path] [--force]

Writes
  public/products/v2/<pid>/<size>.webp        normalized (transparent square, see normalize.py)
  public/products/v2-source/<pid>.webp        original source crop of the offer block (evidence, background kept)
  scripts/catalog/images/manifest.json        per product: source kind, association, flags, sizes, geometry, auto state
Existing files under public/products/v2*/ are left untouched unless --force (assets are versioned by path).
"""
from __future__ import annotations

import json
import re
from collections import Counter, defaultdict

import pymupdf
from PIL import Image

from . import ASSET_VERSION, IMAGE_PIPELINE_VERSION
from . import normalize as N
from . import source as S

PUBLIC = S.ROOT / "public"
OUT_DIR = PUBLIC / "products" / ASSET_VERSION
SRC_DIR = PUBLIC / "products" / f"{ASSET_VERSION}-source"
MANIFEST = S.ROOT / "scripts" / "catalog" / "images" / "manifest.json"
CATALOG = S.ROOT / "src" / "data" / "catalog.json"

EDGE_CONTACT = 0.10   # share of one side of the source image touched by opaque product pixels -> product may be cut
LOW_RES = 120         # content longest side in native pixels
PRICE_RX = re.compile(r"\d+\s*[,.]\s*\d{2}|\d+\s*,\s*-|€|%")


# Builder flags that rule out an automatic clean state; apply.py caps the final state with them too (A-05).
HARD_FLAGS = frozenset({"edge_contact", "far_from_offer", "region_render", "empty_alpha", "off_page"})

def nbox(r: pymupdf.Rect, page: pymupdf.Page) -> dict:
    W, H = page.rect.width, page.rect.height
    x0, y0 = max(0.0, r.x0 / W), max(0.0, r.y0 / H)
    x1, y1 = min(1.0, r.x1 / W), min(1.0, r.y1 / H)
    return {"x": round(x0, 4), "y": round(y0, 4), "width": round(max(0.0, x1 - x0), 4), "height": round(max(0.0, y1 - y0), 4)}


def offer_region(page: pymupdf.Page, box: pymupdf.Rect):
    """Price evidence: union of price-like text spans inside the offer block (text layer)."""
    r = pymupdf.Rect()
    for b in page.get_text("dict", clip=box)["blocks"]:
        for ln in b.get("lines", []):
            for sp in ln["spans"]:
                if PRICE_RX.search(sp["text"]) and box.contains(pymupdf.Rect(sp["bbox"]).tl):
                    r |= pymupdf.Rect(sp["bbox"])
    return None if r.is_empty else r


def _area(b: dict) -> float:
    return b["width"] * b["height"]


def _overlap(a: dict, b: dict) -> float:
    x0, y0 = max(a["x"], b["x"]), max(a["y"], b["y"])
    x1, y1 = min(a["x"] + a["width"], b["x"] + b["width"]), min(a["y"] + a["height"], b["y"] + b["height"])
    return max(0.0, x1 - x0) * max(0.0, y1 - y0)


def _union(a: dict, b: dict) -> dict:
    x0, y0 = min(a["x"], b["x"]), min(a["y"], b["y"])
    x1, y1 = max(a["x"] + a["width"], b["x"] + b["width"]), max(a["y"] + a["height"], b["y"] + b["height"])
    return {"x": round(x0, 4), "y": round(y0, 4), "width": round(x1 - x0, 4), "height": round(y1 - y0, 4)}


def build_one(pid: str, entry: dict, legacy_bbox: dict, docs: dict, shared: Counter, write: bool, force: bool) -> dict:
    spec, cid = entry["spec"], entry["cid"]
    pdf = S.resolve_pdf(entry["pdf"])
    if pdf not in docs:
        docs[pdf] = pymupdf.open(pdf)
    doc = docs[pdf]
    pno = spec["page"] - 1
    page = doc[pno]
    box = S.denorm(spec["box"], page)
    src = S.select_source(doc, page, spec)
    flags: list[str] = []
    rec = {"productId": pid, "catalogId": cid, "page": spec["page"], "kind": src.kind, "association": src.association,
           "xrefs": [d.xref for d in src.draws], "smask": [d.smask for d in src.draws], "note": src.note}
    if src.kind == "none":
        rec.update(flags=["no_source"], auto="missing", sizes=[], content=None)
        return rec
    if src.draws:
        im, union, ppt = S.compose(doc, src.draws)
        if src.kind == "whitebg":
            im = N.key_white_border(im)
        visual_rect = union
    else:
        visual_rect = pymupdf.Rect(src.rect)
        under = [d for d in S.page_draws(page) if d.xref and d.rect.intersects(visual_rect)]
        ppt = max([d.ppt for d in under] or [2.0])
        dpi = int(min(300, max(110, 72 * ppt * 1.25)))
        im = S.render_region(pdf, pno, visual_rect, dpi, clean=True).convert("RGBA")
        ppt = dpi / 72
    rec["ppt"] = round(ppt, 3)
    if src.kind in ("cutout", "whitebg"):
        _, opaque = S.border_stats(im)
        touched = {k: round(v, 3) for k, v in opaque.items() if v > EDGE_CONTACT}
        if touched:
            flags.append("edge_contact")
            rec["edgeContact"] = touched
    else:
        flags.append("rect_background")
        if src.kind == "render":
            flags.append("region_render")
    content = N.trim(im)
    if content is None:
        rec.update(flags=flags + ["empty_alpha"], auto="missing", sizes=[], content=None)
        return rec
    cw, ch = content.size
    rec["content"] = [cw, ch]
    if max(cw, ch) < LOW_RES:
        flags.append("low_res")
    if page.rect.width and not (visual_rect & page.rect).is_empty:
        inside = S._area(visual_rect & page.rect) / max(1e-6, S._area(visual_rect))
        if inside < 0.97:
            flags.append("beyond_page")
    else:
        flags.append("off_page")
    if any(shared[(cid, spec["page"], d.xref)] > 1 for d in src.draws):
        flags.append("shared_visual")
    if len(src.draws) > 3:
        flags.append("multi_image")
    if max(cw, ch) / max(1, min(cw, ch)) > 4:
        flags.append("extreme_aspect")
    # geometry (C1)
    visual = nbox(visual_rect, page)
    tap = legacy_bbox
    ov = _overlap(visual, nbox(box, page)) / max(1e-9, _area(visual))
    if ov < 0.25:
        flags.append("far_from_offer")
    geo = {"visual": visual, "tap": tap, "highlight": tap}
    orr = offer_region(page, box)
    if orr is not None:
        geo["offer"] = nbox(orr, page)
    if "shared_visual" not in flags and "far_from_offer" not in flags and _overlap(visual, tap) > 0 \
            and _area(_union(visual, tap)) <= 1.6 * _area(tap):
        geo["highlight"] = _union(visual, tap)
    rec["geometry"] = geo
    # automatic state (before independent visual review; verified_clean is only granted after review)
    hard = HARD_FLAGS
    if src.kind in ("cutout", "whitebg") and not hard & set(flags):
        auto = "candidate_clean"
    elif src.kind == "photo" and not hard & set(flags):
        auto = "acceptable_source"
    else:
        auto = "needs_review"
    rec["auto"] = auto
    rec["flags"] = flags
    sizes = N.export_sizes(max(cw, ch))
    rec["sizes"] = sizes
    if write:
        d = OUT_DIR / pid
        d.mkdir(parents=True, exist_ok=True)
        for s in sizes:
            f = d / f"{s}.webp"
            if force or not f.exists():
                N.fit_square(content, s).save(f, "WEBP", quality=N.WEBP_QUALITY, method=6)
        SRC_DIR.mkdir(parents=True, exist_ok=True)
        f = SRC_DIR / f"{pid}.webp"
        if force or not f.exists():
            pix = page.get_pixmap(clip=box & page.rect, dpi=150, alpha=False)
            sc = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            sc.thumbnail((480, 480), Image.LANCZOS)
            sc.save(f, "WEBP", quality=74, method=6)
            rec["sourceCrop"] = [sc.width, sc.height]
        else:
            with Image.open(f) as sc:
                rec["sourceCrop"] = [sc.width, sc.height]
    return rec


def run(catalogs=S.PILOT, only=None, write=True, force=False, manifest=MANIFEST) -> list[dict]:
    specs = S.load_specs(catalogs)
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    bbox_by_pid = {}
    offer_pid = {o["id"]: o["productId"] for o in data["offers"]}
    for pl in data["placements"]:
        bbox_by_pid[offer_pid[pl["offerId"]]] = pl["bbox"]
    pids = [p["id"] for p in data["products"] if p["id"] in specs and (not only or p["id"] in only)]
    missing_spec = [p["id"] for p in data["products"] if p["id"] not in specs]
    # how many products use each drawn xref on a page (shared lifestyle photos / grouped variants)
    docs: dict = {}
    shared: Counter = Counter()
    for pid in [p["id"] for p in data["products"] if p["id"] in specs]:
        e = specs[pid]
        pdf = S.resolve_pdf(e["pdf"])
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
        pg = docs[pdf][e["spec"]["page"] - 1]
        for d in S.select_source(docs[pdf], pg, e["spec"]).draws:
            shared[(e["cid"], e["spec"]["page"], d.xref)] += 1
    out = []
    for pid in pids:
        try:
            out.append(build_one(pid, specs[pid], bbox_by_pid[pid], docs, shared, write, force))
        except Exception as ex:  # a failed image never discards the offer: it becomes "missing"
            out.append({"productId": pid, "catalogId": specs[pid]["cid"], "kind": "none", "auto": "missing",
                        "flags": ["build_error"], "note": f"{type(ex).__name__}: {ex}"[:300], "sizes": []})
    if not only:
        man = {"schema": "sparko.images.manifest/1", "pipelineVersion": IMAGE_PIPELINE_VERSION, "assetVersion": ASSET_VERSION,
               "products": {r["productId"]: r for r in out}, "withoutSpec": missing_spec}
        manifest.write_text(json.dumps(man, ensure_ascii=False, indent=1, sort_keys=True), encoding="utf-8")
    return out


def summary(recs: list[dict]) -> str:
    n = len(recs)
    lines = [f"products {n}"]
    for k in ("kind", "association", "auto"):
        c = Counter(r.get(k) for r in recs)
        lines.append(f"{k}: " + ", ".join(f"{a} {b}/{n}" for a, b in c.most_common()))
    fl = Counter(f for r in recs for f in r.get("flags", []))
    lines.append("flags: " + ", ".join(f"{a} {b}/{n}" for a, b in fl.most_common()))
    sz = Counter(tuple(r.get("sizes", [])) for r in recs)
    lines.append("sizes: " + ", ".join(f"{list(a)} {b}" for a, b in sz.most_common()))
    by = defaultdict(Counter)
    for r in recs:
        by[r["catalogId"]][r.get("auto")] += 1
    for cid, c in sorted(by.items()):
        lines.append(f"  {cid}: " + ", ".join(f"{a} {b}" for a, b in c.most_common()))
    return "\n".join(lines)
