"""Additive, reversible migration of src/data/catalog.json to the v2 product images (C1).

  product.image   src -> /products/v2/<pid>/<320|max>.webp (square normalized), + quality, variants, sourceCrop
  placement       + geometry {visual, tap, offer?, highlight}   (legacy bbox untouched)

Legacy assets are never rewritten; the previous product.image objects are kept in legacy-images.json and
`apply --revert` restores them byte-for-byte and removes geometry. Final quality (never "clean" without review):
  verified_clean     reviewers pass, source is a cutout / white packshot, and the builder raised no hard flag
                     (a hard flag caps the state at acceptable_source)
  acceptable_source  reviewers pass on a photo/region source, or only cosmetic defects were seen
  needs_review       any reviewer saw clipping, a partial/wrong product, a name mismatch, a price badge, flyer
                     text or a neighbouring product; or the image was not reviewed twice; or the builder flagged it
                     region_render (page render, not a product crop) / far_from_offer (association is doubtful)
  missing            nothing usable was built (legacy src stays only so old links resolve; UI shows the fallback)
"""
from __future__ import annotations

import json
import pathlib

from . import ASSET_VERSION
from . import build as B
from . import reviews as R

LEGACY = B.MANIFEST.parent / "legacy-images.json"
REVIEWS_DIR = B.S.ROOT.parent / "handover" / "s7-final" / "images" / "reviews"
SHEETS_DIR = B.S.ROOT.parent / "handover" / "s7-final" / "images" / "after"
DISPLAY = 320
UNSAFE = {"cut_off", "partial_product", "wrong_product", "name_mismatch", "price_badge", "text_contamination",
          "neighbour_contamination"}


# Builder flags that always need a human look, whatever the reviewers said (A-05).
REVIEW_FLAGS = frozenset({"region_render", "far_from_offer"})


def final_quality(rec: dict, cons: dict | None) -> str:
    if not rec.get("sizes"):
        return "missing"
    flags = set(rec.get("flags") or [])
    if not cons or cons["verdict"] == "unreviewed" or REVIEW_FLAGS & flags:
        return "needs_review"
    if cons["verdict"] == "pass":
        clean = rec["kind"] in ("cutout", "whitebg") and not B.HARD_FLAGS & flags
        return "verified_clean" if clean else "acceptable_source"
    # A-06 (not applied): a cosmetic-only / meets_standard=false consensus failure stays acceptable_source.
    return "needs_review" if UNSAFE & set(cons["defects"]) else "acceptable_source"


def _ok_box(b: dict | None) -> bool:
    return bool(b) and b["width"] > 0 and b["height"] > 0


def _write(path: pathlib.Path, data: dict) -> None:
    """Same byte layout as src/data/catalog.json today (compact, UTF-8, LF) so the diff stays minimal."""
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")


def run(reviews: str | None = None, revert: bool = False, dry: bool = False, catalog: str | None = None) -> str:
    cat_path = pathlib.Path(catalog) if catalog else B.CATALOG
    data = json.loads(cat_path.read_text(encoding="utf-8"))
    if revert:
        if not LEGACY.exists():
            return "nothing to revert (no legacy-images.json)"
        legacy = json.loads(LEGACY.read_text(encoding="utf-8"))
        n = 0
        for p in data["products"]:
            if p["id"] in legacy["images"]:
                p["image"] = legacy["images"][p["id"]]
                n += 1
        g = 0
        for pl in data["placements"]:
            if pl.pop("geometry", None) is not None:
                g += 1
        if not dry:
            _write(cat_path, data)
        return f"reverted {n} product images, removed geometry from {g} placements{' (dry)' if dry else ''}"

    man = json.loads(B.MANIFEST.read_text(encoding="utf-8"))["products"]
    by_pid = R.load(reviews or REVIEWS_DIR, "after", SHEETS_DIR) if (pathlib.Path(reviews or REVIEWS_DIR)).exists() else {}
    legacy = json.loads(LEGACY.read_text(encoding="utf-8")) if LEGACY.exists() else {"schema": "sparko.images.legacy/1", "images": {}}
    counts: dict[str, int] = {}
    for p in data["products"]:
        rec = man.get(p["id"])
        if rec is None:
            continue
        old = legacy["images"].setdefault(p["id"], p["image"])  # first apply records the original object
        q = final_quality(rec, R.consensus(by_pid[p["id"]]) if p["id"] in by_pid else None)
        counts[q] = counts.get(q, 0) + 1
        img = {k: v for k, v in old.items() if k == "provenance"}
        sizes = rec.get("sizes") or []
        if sizes:
            variants = [{"src": f"/products/{ASSET_VERSION}/{p['id']}/{s}.webp", "width": s, "height": s} for s in sizes]
            main = next((v for v in variants if v["width"] == DISPLAY), variants[-1])
            img.update(src=main["src"], width=main["width"], height=main["height"], variants=variants)
        else:
            img.update(src=old["src"], width=old["width"], height=old["height"])
        img["quality"] = q
        if rec.get("sourceCrop"):
            w, h = rec["sourceCrop"]
            img["sourceCrop"] = {"src": f"/products/{ASSET_VERSION}-source/{p['id']}.webp", "width": w, "height": h}
        p["image"] = {"src": img.pop("src"), "width": img.pop("width"), "height": img.pop("height"), **img}
    offer_pid = {o["id"]: o["productId"] for o in data["offers"]}
    g = 0
    for pl in data["placements"]:
        rec = man.get(offer_pid.get(pl["offerId"], ""))
        geo = (rec or {}).get("geometry")
        if not geo or not all(_ok_box(geo.get(k)) for k in ("visual", "highlight")):
            continue
        out = {"visual": geo["visual"], "tap": pl["bbox"], "highlight": geo["highlight"]}
        if _ok_box(geo.get("offer")):
            out["offer"] = geo["offer"]
        if geo["highlight"] == geo["tap"]:
            out["highlight"] = pl["bbox"]
        pl["geometry"] = out
        g += 1
    if not dry:
        LEGACY.write_text(json.dumps(legacy, ensure_ascii=False, indent=1), encoding="utf-8")  # no sort_keys: revert must keep key order
        _write(cat_path, data)
    total = sum(counts.values())
    return (f"products {total}: " + ", ".join(f"{k} {v}/{total}" for k, v in sorted(counts.items(), key=lambda kv: -kv[1]))
            + f"; geometry on {g}/{len(data['placements'])} placements{' (dry)' if dry else ''}")
