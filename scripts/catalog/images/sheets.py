"""Contact sheets for independent visual review.

before: the live v1 image (/products/<pid>.webp) contain-fitted into a square tile on light grey (#e6e6e6), so a
        transparent cutout, a white background and a coloured flyer background are all distinguishable.
after:  left the v2 normalized image as <ProductImage> shows it (white square), right the original source crop
        (offer block evidence) for association / name / cut-off checks.
Each sheet has numbered tiles; <out>/index.json maps "<sheet>#<n>" -> productId (+ name for the reviewer).
"""
from __future__ import annotations

import json
import pathlib

from PIL import Image, ImageDraw, ImageFont

from . import build as B
from . import source as S

TILE = 210
LABEL = 40
SRC_W = 130


def _font(size):
    for f in ("arial.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(f, size)
        except OSError:
            pass
    return ImageFont.load_default()


def _fit(im: Image.Image, w: int, h: int, bg) -> Image.Image:
    im = im.convert("RGBA")
    k = min(w / im.width, h / im.height)
    im = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.LANCZOS)
    t = Image.new("RGBA", (w, h), bg)
    t.alpha_composite(im, ((w - im.width) // 2, (h - im.height) // 2))
    return t


def make(which: str, out: str, per_sheet: int = 24) -> str:
    outd = pathlib.Path(out)
    outd.mkdir(parents=True, exist_ok=True)
    data = json.loads(B.CATALOG.read_text(encoding="utf-8"))
    pilot = set(S.PILOT)
    prods = {p["id"]: p for p in data["products"]}
    offer_pid = {o["id"]: o["productId"] for o in data["offers"]}
    order = []
    for pl in data["placements"]:
        if pl["catalogId"] in pilot:
            order.append((pl["catalogId"], pl["pdfPageIndex"], pl["bbox"]["y"], pl["bbox"]["x"], offer_pid[pl["offerId"]]))
    order.sort()
    man = json.loads(B.MANIFEST.read_text(encoding="utf-8"))["products"] if which == "after" else {}
    f_num, f_lab = _font(22), _font(11)
    cols = 6 if which == "before" else 4
    tw = TILE if which == "before" else TILE + SRC_W + 6
    index = {}
    by_cat: dict[str, list] = {}
    for cid, *_rest, pid in order:
        by_cat.setdefault(cid, []).append(pid)
    sheets = 0
    for cid, pids in by_cat.items():
        for k in range(0, len(pids), per_sheet):
            part = pids[k:k + per_sheet]
            name = f"{which}-{cid}-{k // per_sheet + 1:02d}"
            rows = (len(part) + cols - 1) // cols
            sheet = Image.new("RGB", (cols * (tw + 8) + 8, rows * (TILE + LABEL + 8) + 8), (90, 90, 90))
            dr = ImageDraw.Draw(sheet)
            for n, pid in enumerate(part, 1):
                p = prods[pid]
                x, y = 8 + ((n - 1) % cols) * (tw + 8), 8 + ((n - 1) // cols) * (TILE + LABEL + 8)
                if which == "before":
                    f = B.PUBLIC / p["image"]["src"].lstrip("/")
                    tile = _fit(Image.open(f), TILE, TILE, (230, 230, 230, 255)) if f.exists() else Image.new("RGBA", (TILE, TILE), (255, 0, 255, 255))
                    sheet.paste(tile.convert("RGB"), (x, y))
                else:
                    r = man.get(pid, {})
                    sizes = r.get("sizes") or []
                    if sizes:
                        im = Image.open(B.OUT_DIR / pid / f"{max(sizes)}.webp")
                        tile = _fit(im, TILE, TILE, (255, 255, 255, 255))
                    else:
                        tile = Image.new("RGBA", (TILE, TILE), (255, 0, 255, 255))
                    sheet.paste(tile.convert("RGB"), (x, y))
                    sf = B.SRC_DIR / f"{pid}.webp"
                    if sf.exists():
                        sheet.paste(_fit(Image.open(sf), SRC_W, TILE, (60, 60, 60, 255)).convert("RGB"), (x + TILE + 6, y))
                dr.rectangle([x, y + TILE, x + tw, y + TILE + LABEL], fill=(255, 255, 255))
                dr.text((x + 3, y + TILE + 1), f"#{n}", fill=(200, 0, 0), font=f_num)
                label = " ".join(v for v in (p.get("brand"), p["name"], p.get("packSize")) if v)
                dr.text((x + 44, y + TILE + 3), label[:34], fill=(0, 0, 0), font=f_lab)
                dr.text((x + 44, y + TILE + 20), label[34:68], fill=(0, 0, 0), font=f_lab)
                index[f"{name}#{n}"] = {"productId": pid, "label": label}
            sheet.save(outd / f"{name}.png")
            sheets += 1
    (outd / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    return f"{sheets} sheets, {len(index)} tiles -> {outd}"
