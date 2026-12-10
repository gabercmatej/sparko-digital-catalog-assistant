"""All-products image sanity check (offline, no network, no API).

For every product in src/data/catalog.json:
  - image.src and every variant / sourceCrop file exists under public/, decodes, and has the stated width x height;
  - the shown image is not blank (near-uniform white, or a single flat colour);
  - quality counts are listed.
Optionally (--sheets DIR) renders contact sheets of every image <ProductImage> would show: white square tiles,
contain fit, labelled with index, id and name (default 48 per sheet), plus index.json (tile -> product id).

Usage:  python scripts/qa/image-check.py [--sheets OUT_DIR] [--per-sheet 48] [--json OUT.json]
Exit 1 when any hard error (missing / undecodable / wrong size / blank) is found.
"""
from __future__ import annotations

import argparse
import collections
import json
import pathlib
import sys

from PIL import Image, ImageDraw, ImageFont, ImageStat

ROOT = pathlib.Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "public"
CATALOG = ROOT / "src" / "data" / "catalog.json"
HIDDEN = {"needs_review", "missing"}  # ProductImage renders the neutral fallback for these


def _font(size: int):
    for name in ("arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def blank_reason(im: Image.Image) -> str | None:
    """'white' when (almost) every visible pixel is near-white, 'flat' when the image is one colour."""
    rgba = im.convert("RGBA")
    bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
    rgb = Image.alpha_composite(bg, rgba).convert("RGB")
    st = ImageStat.Stat(rgb)
    if max(st.stddev) < 4.0:
        return "white" if min(st.mean) > 245 else "flat"
    g = rgb.convert("L").point(lambda v: 255 if v < 235 else 0)
    ink = ImageStat.Stat(g).mean[0] / 255  # share of non-white pixels
    if ink < 0.01:
        return "white"
    return None


def check_file(src: str, w: int | None, h: int | None) -> tuple[Image.Image | None, str | None]:
    if not src or not src.startswith("/"):
        return None, f"bad src {src!r}"
    f = PUBLIC / src.lstrip("/")
    if not f.is_file():
        return None, f"missing file {src}"
    try:
        im = Image.open(f)
        im.load()
    except Exception as e:  # noqa: BLE001
        return None, f"undecodable {src}: {e}"
    if w is not None and h is not None and im.size != (w, h):
        return im, f"size {src}: file {im.size[0]}x{im.size[1]} != stated {w}x{h}"
    return im, None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sheets", default=None)
    ap.add_argument("--per-sheet", type=int, default=48)
    ap.add_argument("--json", default=None)
    a = ap.parse_args()

    products = json.loads(CATALOG.read_text(encoding="utf-8"))["products"]
    qual = collections.Counter()
    errors: list[str] = []
    shown: list[tuple[dict, Image.Image]] = []
    files_checked = 0
    for p in products:
        img = p.get("image") or {}
        q = img.get("quality") or "acceptable_source"
        qual[q] += 1
        refs = []
        if img.get("src"):
            refs.append((img["src"], img.get("width"), img.get("height")))
        for v in img.get("variants") or []:
            refs.append((v["src"], v.get("width"), v.get("height")))
        if img.get("sourceCrop"):
            sc = img["sourceCrop"]
            refs.append((sc["src"], sc.get("width"), sc.get("height")))
        if q not in HIDDEN and not img.get("src"):
            errors.append(f"{p['id']}: quality {q} but no src")
        main_im = None
        for src, w, h in refs:
            im, err = check_file(src, w, h)
            files_checked += 1
            if err:
                errors.append(f"{p['id']}: {err}")
            if src == img.get("src"):
                main_im = im
            if im is not None and err is None:
                b = blank_reason(im)
                if b:
                    errors.append(f"{p['id']}: blank ({b}) {src}")
        if q not in HIDDEN and main_im is not None:
            # largest variant gives the best contact-sheet tile
            best = max([(v.get("width") or 0, v["src"]) for v in img.get("variants") or []] + [(img.get("width") or 0, img["src"])])
            tile_im = Image.open(PUBLIC / best[1].lstrip("/")) if best[1] != img["src"] else main_im
            shown.append((p, tile_im))

    report = {
        "products": len(products),
        "quality": dict(sorted(qual.items())),
        "shown": len(shown),
        "placeholders": sum(qual[q] for q in HIDDEN),
        "filesChecked": files_checked,
        "errors": errors,
    }
    print(json.dumps({k: v for k, v in report.items() if k != "errors"}, ensure_ascii=False))
    print(f"errors: {len(errors)}")
    for e in errors:
        print("  " + e)

    if a.sheets:
        out = pathlib.Path(a.sheets)
        out.mkdir(parents=True, exist_ok=True)
        T, LH, COLS = 200, 34, 8
        f_lab = _font(11)
        index = {}
        n = 0
        for s0 in range(0, len(shown), a.per_sheet):
            n += 1
            chunk = shown[s0:s0 + a.per_sheet]
            rows = (len(chunk) + COLS - 1) // COLS
            sheet = Image.new("RGB", (COLS * (T + 8) + 8, rows * (T + LH + 8) + 8), (90, 90, 90))
            d = ImageDraw.Draw(sheet)
            name = f"shown-{n:02d}"
            for i, (p, im) in enumerate(chunk):
                x = 8 + (i % COLS) * (T + 8)
                y = 8 + (i // COLS) * (T + LH + 8)
                box = Image.new("RGB", (T, T), (255, 255, 255))
                rgba = im.convert("RGBA")
                sc = min(T / rgba.width, T / rgba.height)
                r = rgba.resize((max(1, round(rgba.width * sc)), max(1, round(rgba.height * sc))), Image.LANCZOS)
                box.paste(r, ((T - r.width) // 2, (T - r.height) // 2), r)
                sheet.paste(box, (x, y))
                tag = f"{name}#{i + 1}"
                index[tag] = p["id"]
                d.rectangle([x, y + T, x + T, y + T + LH], fill=(255, 255, 255))
                d.text((x + 2, y + T + 1), f"#{i + 1} {p['id']}"[:34], fill=(120, 0, 0), font=f_lab)
                d.text((x + 2, y + T + 16), (p.get("name") or "")[:34], fill=(0, 0, 0), font=f_lab)
            sheet.save(out / f"{name}.png")
        (out / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"{len(shown)} shown images on {n} sheets -> {out}")

    if a.json:
        pathlib.Path(a.json).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
