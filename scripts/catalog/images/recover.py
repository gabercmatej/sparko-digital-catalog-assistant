"""S8 placeholder recovery: candidates -> reviewed decision -> versioned asset -> catalog image fields (A-07 safe).

Local, deterministic, no generative imagery and no inpainting. Every candidate is pixels taken from the catalogue PDF
(embedded image assets with their own soft masks, or a rendered page region with text and vector art removed) or a
previously shipped production asset. A candidate is described by a *recipe* (method + parameters), so the exact
pixels can be rebuilt from the PDF at any time and compared by sha256.

  python -m scripts.catalog.images recover cands  --out DIR [--state needs_review] [--catalogs a,b] [--pids a,b]
  python -m scripts.catalog.images recover custom --out DIR --pid P --key K (--box x0,y0,x1,y1 [--raw] | --xrefs 1,2 [--keywhite])
  python -m scripts.catalog.images recover sheet  --proposals F --cands DIR --out DIR [--per-sheet 12]
  python -m scripts.catalog.images recover sample --out DIR [--n 60] [--seed 8] [--pids a,b]   (QA of shown images)
  python -m scripts.catalog.images recover record --proposals F --reviews F1,F2 --cands DIR
  python -m scripts.catalog.images recover build  [--decisions F] [--check]
  python -m scripts.catalog.images recover apply  [--decisions F] [--catalog PATH] [--dry]

Decisions (scripts/catalog/images/decisions.jsonl, in the repo, one JSON object per line, latest line per product
wins) are keyed by productId and carry the recipe plus the sha256 of the normalized master PNG. `build` re-creates
the pixels from the recipe and refuses (never writes) when the sha256 differs, so a changed PDF, a changed pipeline or
a re-import cannot attach an old verdict to new pixels. `apply` only rewrites `products[].image` for decided products.
"""
from __future__ import annotations

import hashlib
import io
import json
import pathlib
import shutil

import pymupdf
from PIL import Image, ImageDraw

from . import IMAGE_PIPELINE_VERSION
from . import build as B
from . import normalize as N
from . import source as S
from .sheets import _fit, _font

ASSET = "v3"                                   # public/products/v3/<pid>/<size>.webp (new path, never overwrites v2)
OUT_DIR = B.PUBLIC / "products" / ASSET
DECISIONS = B.MANIFEST.parent / "decisions.jsonl"
CTX_DPI = 110
MAX_DPI = 300
TILE = 240
CHECKER = ((236, 236, 236), (214, 214, 214))
RESTORE_STATES = ("verified_clean", "acceptable_source")
# same vocabulary as reviews.py; UNSAFE as apply.final_quality: any of these keeps the placeholder
UNSAFE = {"cut_off", "partial_product", "wrong_product", "name_mismatch", "price_badge", "text_contamination",
          "neighbour_contamination"}


# ----------------------------------------------------------------------------- helpers
def sha(im: Image.Image) -> str:
    """sha256 of the canonical PNG encoding of an RGBA image (pixel identity, not file identity)."""
    b = io.BytesIO()
    im.convert("RGBA").save(b, "PNG", optimize=False, compress_level=6)
    return hashlib.sha256(b.getvalue()).hexdigest()


def _catalog() -> dict:
    return json.loads(B.CATALOG.read_text(encoding="utf-8"))


def _doc_cache():
    docs: dict = {}

    def get(pdf):
        if pdf not in docs:
            docs[pdf] = pymupdf.open(pdf)
        return docs[pdf]
    return get


def _checker(w: int, h: int, cell: int = 12) -> Image.Image:
    t = Image.new("RGBA", (w, h), CHECKER[0] + (255,))
    d = ImageDraw.Draw(t)
    for y in range(0, h, cell):
        for x in range((y // cell) % 2 * cell, w, 2 * cell):
            d.rectangle([x, y, x + cell - 1, y + cell - 1], fill=CHECKER[1] + (255,))
    return t


def _tile(im: Image.Image, w: int, h: int) -> Image.Image:
    t = _checker(w, h)
    t.alpha_composite(_fit(im, w, h, (0, 0, 0, 0)))
    return t


# ----------------------------------------------------------------------------- recipes -> pixels
def render(recipe: dict, specs: dict, get) -> Image.Image:
    """Recipe -> RGBA pixels (not yet normalized). Methods:
      crop   rendered page region `box` (page-normalized x0,y0,x1,y1); clean=True removes text + vector art first
      xrefs  embedded image drawings composed with their page transforms (soft masks kept); keywhite keys the
             near-white background connected to the border (interior whites kept)
      v2     the S7 normalized asset (public/products/v2/<pid>/<max>.webp)
      s6     the S6 production asset (legacy-images.json src)
    """
    pid, m = recipe["pid"], recipe["method"]
    if m in ("v2", "s6"):
        f = pathlib.Path(recipe["file"])
        return Image.open(S.ROOT / f).convert("RGBA")
    e = specs[pid]
    doc = get(S.resolve_pdf(e["pdf"]))
    page = doc[e["spec"]["page"] - 1]
    if m == "crop":
        r = S.denorm(recipe["box"], page) & page.rect
        under = [d for d in S.page_draws(page) if d.xref and d.rect.intersects(r)]
        ppt = max([d.ppt for d in under] or [2.0])
        dpi = int(min(MAX_DPI, max(150, 72 * ppt)))
        return S.render_region(S.resolve_pdf(e["pdf"]), page.number, r, dpi, clean=recipe.get("clean", True)).convert("RGBA")
    if m == "xrefs":
        draws = [d for d in S.page_draws(page) if d.idx in set(recipe["draws"])]
        if not draws:
            raise ValueError(f"{pid}: draws {recipe['draws']} not on page")
        im, _, _ = S.compose(doc, draws)
        if recipe.get("keywhite"):
            im = N.key_white_border(im)
        return im
    raise ValueError(f"unknown method {m}")


def normalized_master(im: Image.Image) -> Image.Image | None:
    """Trimmed content (the thing fit_square scales); None when nothing opaque is left."""
    return N.trim(im)


def checks(im: Image.Image, method: str) -> list[str]:
    """Automatic signals shown to reviewers (never a verdict by themselves)."""
    out = []
    c = N.trim(im)
    if c is None:
        return ["empty"]
    if max(c.size) < B.LOW_RES:
        out.append("low_res")
    if method == "xrefs":
        _, opaque = S.border_stats(im)
        touched = [k for k, v in opaque.items() if v > B.EDGE_CONTACT]
        if touched:
            out.append("edge_contact:" + "/".join(touched))
    return out


# ----------------------------------------------------------------------------- candidates
def _ctx(page: pymupdf.Page, box: pymupdf.Rect, crop: pymupdf.Rect | None) -> Image.Image:
    g = box + (-0.45 * box.width, -0.35 * box.height, 0.45 * box.width, 0.35 * box.height)
    g &= page.rect
    pix = page.get_pixmap(clip=g, dpi=CTX_DPI, alpha=False)
    im = Image.frombytes("RGB", (pix.width, pix.height), pix.samples).convert("RGBA")
    d = ImageDraw.Draw(im)
    k = CTX_DPI / 72

    def rr(r, col, w):
        d.rectangle([(r.x0 - g.x0) * k, (r.y0 - g.y0) * k, (r.x1 - g.x0) * k, (r.y1 - g.y0) * k], outline=col, width=w)
    # page-normalized grid (every 0.025, labelled every 0.05) so a producer can read custom crop coordinates
    W, H = page.rect.width, page.rect.height
    ov = Image.new("RGBA", im.size, (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)
    f = _font(11)
    for i in range(0, 41):
        t = i / 40
        x, y = (t * W - g.x0) * k, (t * H - g.y0) * k
        major = i % 2 == 0
        col = (0, 255, 255, 150) if major else (0, 255, 255, 70)
        if 0 <= x < im.width:
            od.line([(x, 0), (x, im.height)], fill=col, width=1)
            if major:
                od.rectangle([x + 1, 0, x + 30, 12], fill=(0, 0, 0, 170))
                od.text((x + 2, 0), f"{t:.2f}", fill=(0, 255, 255, 255), font=f)
        if 0 <= y < im.height:
            od.line([(0, y), (im.width, y)], fill=col, width=1)
            if major:
                od.rectangle([0, y + 1, 29, y + 13], fill=(0, 0, 0, 170))
                od.text((1, y + 1), f"{t:.2f}", fill=(0, 255, 255, 255), font=f)
    im.alpha_composite(ov)
    rr(box, (230, 0, 0, 255), 3)
    if crop is not None:
        rr(crop, (0, 90, 255, 255), 2)
    return im


def _ctx_plain(page: pymupdf.Page, box: pymupdf.Rect) -> Image.Image:
    """Unannotated page context (for the review sheets: what the shopper sees in the flyer)."""
    g = box + (-0.45 * box.width, -0.35 * box.height, 0.45 * box.width, 0.35 * box.height)
    g &= page.rect
    pix = page.get_pixmap(clip=g, dpi=CTX_DPI, alpha=False)
    im = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    d = ImageDraw.Draw(im)
    k = CTX_DPI / 72
    d.rectangle([(box.x0 - g.x0) * k, (box.y0 - g.y0) * k, (box.x1 - g.x0) * k, (box.y1 - g.y0) * k], outline=(230, 0, 0), width=2)
    return im


def candidates(pid: str, e: dict, prod: dict, legacy: dict, get) -> list[dict]:
    """Automatic candidate recipes for one product (each later rendered and shown to the producer)."""
    spec = e["spec"]
    doc = get(S.resolve_pdf(e["pdf"]))
    page = doc[spec["page"] - 1]
    box = S.denorm(spec["box"], page)
    out = []
    v2 = sorted((B.OUT_DIR / pid).glob("*.webp"), key=lambda f: int(f.stem))
    if v2:
        out.append({"key": "v2", "method": "v2", "file": v2[-1].relative_to(S.ROOT).as_posix()})
    s6 = (legacy.get(pid) or {}).get("src")
    if s6 and (B.PUBLIC / s6.lstrip("/")).exists():
        out.append({"key": "s6", "method": "s6", "file": ("public" + s6)})
    img = spec.get("image") or {}
    cr = img.get("crop") or img.get("plain")
    if cr:
        out.append({"key": "crop", "method": "crop", "box": [round(v, 4) for v in cr], "clean": True})
    out.append({"key": "box", "method": "crop", "box": [round(v, 4) for v in spec["box"]], "clean": True})
    # every embedded drawing that sits mostly inside the (grown) offer box, alone
    grown = box + (-0.15 * box.width, -0.15 * box.height, 0.15 * box.width, 0.15 * box.height)
    draws = [d for d in S.page_draws(page) if d.xref]
    near = []
    for d in draws:
        r = d.rect & page.rect
        if r.is_empty:
            continue
        inside = S._area(r & grown) / max(1e-6, S._area(r))
        if inside >= 0.5 and S._area(r) >= 0.03 * S._area(box) and S._area(r) <= 4 * S._area(box):
            near.append(d)
    near.sort(key=lambda d: -S._area(d.rect & box))
    for d in near[:6]:
        out.append({"key": f"d{d.idx}", "method": "xrefs", "draws": [d.idx], "xref": d.xref, "smask": bool(d.smask),
                    "keywhite": False})
    return out


def cmd_cands(out: str, state: str = "needs_review", catalogs=None, pids=None) -> str:
    outd = pathlib.Path(out)
    outd.mkdir(parents=True, exist_ok=True)
    data = _catalog()
    cats = tuple(catalogs) if catalogs else S.PILOT
    specs = S.load_specs(cats)
    legacy = json.loads(B.MANIFEST.with_name("legacy-images.json").read_text(encoding="utf-8"))["images"]
    get = _doc_cache()
    f_lab, f_head = _font(13), _font(15)
    done = 0
    index = []
    for p in data["products"]:
        pid = p["id"]
        if pid not in specs or (pids and pid not in pids) or (not pids and p["image"].get("quality") != state):
            continue
        e = specs[pid]
        doc = get(S.resolve_pdf(e["pdf"]))
        page = doc[e["spec"]["page"] - 1]
        box = S.denorm(e["spec"]["box"], page)
        img = e["spec"].get("image") or {}
        cr = img.get("crop") or img.get("plain")
        pd = outd / pid
        pd.mkdir(exist_ok=True)
        ctx = _ctx(page, box, S.denorm(cr, page) if cr else None)
        ctx.convert("RGB").save(pd / "context.png")
        plain = _ctx_plain(page, box)
        plain.save(pd / "context-plain.png")
        recs = []
        for r in candidates(pid, e, p, legacy, get):
            r["pid"] = pid
            try:
                im = render(r, specs, get)
            except Exception as ex:  # a broken candidate is listed, never silently dropped
                r["error"] = f"{type(ex).__name__}: {ex}"[:200]
                recs.append(r)
                continue
            im.save(pd / f"{r['key']}.png")
            c = N.trim(im)
            r["size"] = list(c.size) if c else None
            r["checks"] = checks(im, r["method"])
            recs.append(r)
        (pd / "cands.json").write_text(json.dumps({"pid": pid, "catalogId": e["cid"], "page": e["spec"]["page"],
                                                   "name": p.get("name"), "brand": p.get("brand"),
                                                   "descriptor": e["spec"].get("descriptor"), "pack": e["spec"].get("pack"),
                                                   "box": e["spec"]["box"], "crop": cr, "candidates": recs},
                                                  ensure_ascii=False, indent=1), encoding="utf-8")
        _panel(pd, p, e, ctx, recs, f_lab, f_head)
        index.append({"pid": pid, "catalogId": e["cid"], "name": p.get("name"), "panel": f"{pid}/panel.png"})
        done += 1
    (outd / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    return f"candidates for {done} products -> {outd}"


def _panel(pd: pathlib.Path, p: dict, e: dict, ctx: Image.Image, recs: list[dict], f_lab, f_head) -> None:
    ok = [r for r in recs if "error" not in r]
    cols = 3
    rows = max(1, -(-len(ok) // cols))
    cw = 520
    ch = max(rows * (TILE + 26), 300)
    W = cw + 16 + cols * (TILE + 8) + 8
    H = 50 + ch + 8
    sheet = Image.new("RGB", (W, H), (70, 70, 70))
    d = ImageDraw.Draw(sheet)
    title = f"{p['id']}  |  {p.get('brand') or ''} {p.get('name')}  |  {e['spec'].get('descriptor') or ''}  |  {e['spec'].get('pack') or ''}"
    d.text((8, 6), title[:170], fill=(255, 255, 255), font=f_head)
    d.text((8, 27), f"{e['cid']} page {e['spec']['page']}   red = offer box, blue = curated image crop", fill=(200, 200, 200), font=f_lab)
    sheet.paste(_fit(ctx, cw, ch, (70, 70, 70, 255)).convert("RGB"), (8, 50))
    for i, r in enumerate(ok):
        x = cw + 16 + (i % cols) * (TILE + 8)
        y = 50 + (i // cols) * (TILE + 26)
        im = Image.open(pd / f"{r['key']}.png")
        sheet.paste(_tile(im, TILE, TILE).convert("RGB"), (x, y + 22))
        info = f"{r['key']} {r['method']}{' alpha' if r.get('smask') else ''} {r.get('size')}"
        if r.get("checks"):
            info += " " + ",".join(r["checks"])
        d.text((x, y + 4), info[:38], fill=(255, 255, 120), font=f_lab)
    sheet.save(pd / "panel.png")


def cmd_custom(out: str, pid: str, key: str, box=None, raw=False, xrefs=None, draws=None, keywhite=False) -> str:
    """Add one producer-defined candidate (a tighter / wider region, or a chosen set of embedded drawings)."""
    pd = pathlib.Path(out) / pid
    meta = json.loads((pd / "cands.json").read_text(encoding="utf-8"))
    specs = S.load_specs((meta["catalogId"],))
    get = _doc_cache()
    if box:
        r = {"key": key, "pid": pid, "method": "crop", "box": [round(float(v), 4) for v in box], "clean": not raw}
    else:
        e = specs[pid]
        page = get(S.resolve_pdf(e["pdf"]))[e["spec"]["page"] - 1]
        ds = S.page_draws(page)
        idx = [int(v) for v in draws] if draws else [d.idx for d in ds if d.xref in {int(v) for v in xrefs}]
        r = {"key": key, "pid": pid, "method": "xrefs", "draws": sorted(idx), "keywhite": bool(keywhite),
             "smask": any(d.smask for d in ds if d.idx in idx)}
    im = render(r, specs, get)
    im.save(pd / f"{key}.png")
    c = N.trim(im)
    r["size"] = list(c.size) if c else None
    r["checks"] = checks(im, r["method"])
    meta["candidates"] = [c for c in meta["candidates"] if c["key"] != key] + [r]
    (pd / "cands.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    tile = _tile(im, 480, 480)
    tile.convert("RGB").save(pd / f"{key}.preview.png")
    return f"{pid} {key}: {r['method']} size {r['size']} checks {r['checks']} -> {pd / (key + '.preview.png')}"


# ----------------------------------------------------------------------------- review sheets of proposals
def cmd_sheet(proposals: str, cands: str, out: str, per_sheet: int = 12) -> str:
    """Review sheet: per proposal the normalized result as <ProductImage> shows it (white square) next to the page
    context (offer box red). Placeholder proposals are listed too (so a reviewer can object to a placeholder)."""
    outd = pathlib.Path(out)
    outd.mkdir(parents=True, exist_ok=True)
    props = [json.loads(l) for l in pathlib.Path(proposals).read_text(encoding="utf-8").splitlines() if l.strip()]
    props = [p for p in props if p.get("decision") == "restore"]
    f_num, f_lab = _font(20), _font(12)
    TW, CW, LH = 230, 300, 44
    cols = 2
    index = {}
    n_sheets = 0
    for s0 in range(0, len(props), per_sheet):
        chunk = props[s0:s0 + per_sheet]
        rows = -(-len(chunk) // cols)
        W = cols * (TW + CW + 24) + 8
        H = rows * (max(TW, 230) + LH + 10) + 8
        sheet = Image.new("RGB", (W, H), (80, 80, 80))
        d = ImageDraw.Draw(sheet)
        n_sheets += 1
        name = f"{pathlib.Path(proposals).stem}-{n_sheets:02d}"
        for i, pr in enumerate(chunk):
            pd = pathlib.Path(cands) / pr["productId"]
            meta = json.loads((pd / "cands.json").read_text(encoding="utf-8"))
            im = Image.open(pd / f"{pr['candidate']}.png").convert("RGBA")
            c = N.trim(im)
            x = 8 + (i % cols) * (TW + CW + 24)
            y = 8 + (i // cols) * (TW + LH + 10)
            white = Image.new("RGBA", (TW, TW), (255, 255, 255, 255))
            white.alpha_composite(N.fit_square(c, TW))
            sheet.paste(white.convert("RGB"), (x, y + LH))
            ctx = Image.open(pd / "context-plain.png").convert("RGBA")
            sheet.paste(_fit(ctx, CW, TW, (80, 80, 80, 255)).convert("RGB"), (x + TW + 8, y + LH))
            tag = f"{name}#{i + 1}"
            index[tag] = {"productId": pr["productId"], "candidate": pr["candidate"]}
            d.text((x, y), f"#{i + 1}", fill=(255, 230, 0), font=f_num)
            label = f"{(meta.get('brand') or '')} {meta.get('name')}".strip()
            d.text((x + 40, y + 2), label[:62], fill=(255, 255, 255), font=f_lab)
            d.text((x + 40, y + 20), f"{(meta.get('descriptor') or '')} {meta.get('pack') or ''}"[:62], fill=(200, 200, 200), font=f_lab)
        sheet.save(outd / f"{name}.png")
    idx_f = outd / "index.json"
    old = json.loads(idx_f.read_text(encoding="utf-8")) if idx_f.exists() else {}
    old.update(index)
    idx_f.write_text(json.dumps(old, ensure_ascii=False, indent=1), encoding="utf-8")
    return f"{len(props)} restore proposals on {n_sheets} sheets -> {outd}"


def cmd_sample(out: str, n: int = 60, seed: int = 8, pids=None, per_sheet: int = 12) -> str:
    """QA sheets of images that are *shown* today (verified_clean / acceptable_source): the displayed asset on a white
    square as ProductImage renders it, next to the plain page context. Random sample (fixed seed) plus named pids."""
    import random
    outd = pathlib.Path(out)
    outd.mkdir(parents=True, exist_ok=True)
    data = _catalog()
    specs = S.load_specs(S.PILOT)
    shown = [p for p in data["products"] if p["image"].get("quality") in RESTORE_STATES and p["id"] in specs]
    pool = sorted(p["id"] for p in shown)
    pick = random.Random(seed).sample(pool, min(n, len(pool)))
    named = [x for x in (pids or []) if x not in pick]
    order = named + pick
    byid = {p["id"]: p for p in data["products"]}
    get = _doc_cache()
    f_num, f_lab = _font(20), _font(12)
    TW, CW, LH, cols = 230, 300, 44, 2
    index, n_sheets = {}, 0
    for s0 in range(0, len(order), per_sheet):
        chunk = order[s0:s0 + per_sheet]
        rows = -(-len(chunk) // cols)
        sheet = Image.new("RGB", (cols * (TW + CW + 24) + 8, rows * (TW + LH + 10) + 8), (80, 80, 80))
        d = ImageDraw.Draw(sheet)
        n_sheets += 1
        name = f"sample-{n_sheets:02d}"
        for i, pid in enumerate(chunk):
            p, e = byid[pid], specs[pid]
            doc = get(S.resolve_pdf(e["pdf"]))
            page = doc[e["spec"]["page"] - 1]
            ctx = _ctx_plain(page, S.denorm(e["spec"]["box"], page))
            x = 8 + (i % cols) * (TW + CW + 24)
            y = 8 + (i // cols) * (TW + LH + 10)
            white = Image.new("RGBA", (TW, TW), (255, 255, 255, 255))
            src = p["image"]["src"]
            try:
                im = Image.open(B.PUBLIC / src.lstrip("/")).convert("RGBA")
                white.alpha_composite(N.fit_square(im, TW))
            except Exception as ex:  # a missing file is itself a finding
                ImageDraw.Draw(white).text((8, 8), f"MISSING {type(ex).__name__}", fill=(200, 0, 0), font=f_lab)
            sheet.paste(white.convert("RGB"), (x, y + LH))
            sheet.paste(_fit(ctx.convert("RGBA"), CW, TW, (80, 80, 80, 255)).convert("RGB"), (x + TW + 8, y + LH))
            tag = f"{name}#{i + 1}"
            index[tag] = {"productId": pid, "src": src, "quality": p["image"].get("quality"),
                          "named": pid in named, "catalogId": e["cid"]}
            d.text((x, y), f"#{i + 1}", fill=(255, 230, 0), font=f_num)
            d.text((x + 40, y + 2), f"{p.get('brand') or ''} {p.get('name')}".strip()[:62], fill=(255, 255, 255), font=f_lab)
            d.text((x + 40, y + 20), f"{e['spec'].get('descriptor') or ''} {e['spec'].get('pack') or ''}"[:62],
                   fill=(200, 200, 200), font=f_lab)
        sheet.save(outd / f"{name}.png")
    (outd / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
    return f"{len(order)} shown images ({len(named)} named + {len(pick)} random of {len(pool)}, seed {seed}) on {n_sheets} sheets -> {outd}"


# ----------------------------------------------------------------------------- decisions -> assets -> catalog
def load_decisions(path: str | pathlib.Path | None = None) -> dict[str, dict]:
    f = pathlib.Path(path) if path else DECISIONS
    out: dict[str, dict] = {}
    if not f.exists():
        return out
    for line in f.read_text(encoding="utf-8").splitlines():
        if line.strip():
            r = json.loads(line)
            out[r["productId"]] = r  # latest line per product wins (append-only log)
    return out


def ceiling(recipe: dict, checks_: list[str], manifest_rec: dict | None) -> str:
    """Highest state a restored image may get. Only an isolated product asset from the PDF (embedded image with its
    own soft mask, or a keyed white-background packshot) without edge contact can be verified_clean; page-region
    renders (flyer crops), photos, older S6 images and anything touching an edge stay acceptable_source at most."""
    if any(c.startswith("edge_contact") or c in ("empty", "low_res") for c in checks_):
        return "acceptable_source"
    m = recipe["method"]
    if m == "xrefs" and (recipe.get("smask") or recipe.get("keywhite")):
        return "verified_clean"
    if m == "v2" and manifest_rec and manifest_rec.get("kind") in ("cutout", "whitebg") \
            and not set(manifest_rec.get("flags", [])) & B.HARD_FLAGS:
        return "verified_clean"
    return "acceptable_source"


def valid_restore(r: dict) -> str | None:
    """Why a restore decision may NOT be applied (None = ok): >= 2 independent passing visual reviews, no failing one,
    reviewers differ from the producer, quality within the ceiling."""
    revs = r.get("reviews") or []
    passes = {v["by"] for v in revs if v.get("verdict") == "pass"}
    if any(v.get("verdict") != "pass" for v in revs):
        return "a reviewer did not pass it"
    if any(set(v.get("defects") or []) & UNSAFE for v in revs):
        return "a reviewer reported an unsafe defect"
    if r.get("producer") in passes:
        return "producer reviewed own candidate"
    if len(passes) < 2:
        return f"{len(passes)} independent passing reviews (< 2)"
    order = ["acceptable_source", "verified_clean"]
    if r.get("quality") not in order or order.index(r["quality"]) > order.index(r.get("ceiling", "acceptable_source")):
        return f"quality {r.get('quality')} above ceiling {r.get('ceiling')}"
    return None


def _asset_dir(pid: str, digest: str) -> pathlib.Path:
    return OUT_DIR / pid / digest[:12]


def _v2_master(pid: str) -> tuple[pathlib.Path, Image.Image | None]:
    f = sorted((B.OUT_DIR / pid).glob("*.webp"), key=lambda f: int(f.stem))[-1]
    return f, N.trim(Image.open(f).convert("RGBA"))


def cmd_build(decisions=None, check=False) -> str:
    """Re-create every restore decision from its recipe, verify the sha256, write v3 sizes (never overwrite).
    A `v2` decision keeps the S7 asset in place (nothing written; its sha is still verified)."""
    dec = load_decisions(decisions)
    specs = S.load_specs(S.PILOT)
    get = _doc_cache()
    ok = bad = wrote = 0
    problems = []
    for pid, r in sorted(dec.items()):
        if r["decision"] != "restore":
            continue
        im = render({**r["recipe"], "pid": pid}, specs, get)
        c = normalized_master(im)
        digest = sha(c) if c is not None else ""
        if digest != r["masterSha256"]:
            bad += 1
            problems.append(f"{pid}: recipe gives {digest[:12]}, decision says {r['masterSha256'][:12]} (pixels changed: review again)")
            continue
        ok += 1
        if check or r["recipe"]["method"] == "v2":
            continue
        d = _asset_dir(pid, digest)
        d.mkdir(parents=True, exist_ok=True)
        for s in N.export_sizes(max(c.size)):
            f = d / f"{s}.webp"
            if not f.exists():
                N.fit_square(c, s).save(f, "WEBP", quality=N.WEBP_QUALITY, method=6)
                wrote += 1
    return f"restore decisions verified {ok}, sha mismatch {bad}, files written {wrote}" + "".join("\n  " + p for p in problems[:40])


def cmd_apply(decisions=None, catalog=None, dry=False) -> str:
    """Rewrite products[].image for decided products only (an image-only change; ids, prices, validity untouched).

    restore (v3)   src/variants -> /products/v3/<pid>/<sha12>/<size>.webp, quality from the decision; sourceCrop
                   (the S7 source crop, which no longer describes the shown image) is dropped
    restore (v2)   S7 asset kept, only quality changes
    placeholder    quality needs_review (the UI shows the placeholder); src kept so old links still resolve
    The previous image object is recorded in the decision line (`before`), so rollback is the dataset rollback."""
    dec = load_decisions(decisions)
    cat_path = pathlib.Path(catalog) if catalog else B.CATALOG
    data = json.loads(cat_path.read_text(encoding="utf-8"))
    counts: dict[str, int] = {}
    refused = []
    for p in data["products"]:
        r = dec.get(p["id"])
        if not r:
            continue
        img = dict(p["image"])
        if r["decision"] == "restore":
            why = valid_restore(r)
            if why:
                refused.append(f"{p['id']}: {why}")
                continue
            if r["recipe"]["method"] == "v2":
                f, c = _v2_master(p["id"])
                if c is None or sha(c) != r["masterSha256"]:
                    refused.append(f"{p['id']}: v2 asset changed since review")
                    continue
                img["quality"] = r["quality"]
            else:
                d = _asset_dir(p["id"], r["masterSha256"])
                sizes = sorted(int(f.stem) for f in d.glob("*.webp"))
                if not sizes:
                    raise FileNotFoundError(f"{p['id']}: no v3 assets in {d} (run `recover build` first)")
                base = f"/products/{ASSET}/{p['id']}/{r['masterSha256'][:12]}"
                variants = [{"src": f"{base}/{s}.webp", "width": s, "height": s} for s in sizes]
                main = next((v for v in variants if v["width"] == 320), variants[-1])
                img = {"src": main["src"], "width": main["width"], "height": main["height"],
                       **{k: v for k, v in img.items() if k == "provenance"},
                       "variants": variants, "quality": r["quality"]}
        else:
            img["quality"] = "needs_review"
        p["image"] = img
        key = r["decision"] + ("/" + r["recipe"]["method"] if r["decision"] == "restore" else "")
        counts[key] = counts.get(key, 0) + 1
    if refused:
        raise SystemExit("refused (fix the decision log, nothing written):\n  " + "\n  ".join(refused[:40]))
    if not dry:
        from .apply import _write
        _write(cat_path, data)
    return f"applied {dict(sorted(counts.items()))}{' (dry)' if dry else ''}"


def cmd_record(proposals: str, reviews: list[str], cands: str, out: str | None = None) -> str:
    """Join producer proposals + reviewer verdicts into decision lines (appended to the repo log).

    proposals  jsonl {productId, decision, candidate, quality?, reason, producer}
    reviews    jsonl files {productId, candidate, by, verdict pass|fail, defects[], note}
    The recipe and pixel sha256 are taken from the candidate directory, so a verdict is bound to exact pixels."""
    import datetime as _dt
    props = [json.loads(l) for l in pathlib.Path(proposals).read_text(encoding="utf-8").splitlines() if l.strip()]
    revs: dict[str, list] = {}
    for rf in reviews:
        for l in pathlib.Path(rf).read_text(encoding="utf-8").splitlines():
            if l.strip():
                v = json.loads(l)
                revs.setdefault(v["productId"], []).append(v)
    manifest = json.loads(B.MANIFEST.read_text(encoding="utf-8"))["products"] if B.MANIFEST.exists() else {}
    data = {p["id"]: p for p in _catalog()["products"]}
    now = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines, stats = [], {}
    for pr in props:
        pid = pr["productId"]
        meta = json.loads((pathlib.Path(cands) / pid / "cands.json").read_text(encoding="utf-8"))
        before = {k: data[pid]["image"].get(k) for k in ("src", "quality")}
        rec = {"productId": pid, "catalogId": meta["catalogId"], "decision": pr["decision"], "producer": pr["producer"],
               "reason": pr.get("reason", ""), "before": before, "at": now, "pipeline": IMAGE_PIPELINE_VERSION,
               "tool": "recover/1"}
        if pr["decision"] == "restore":
            c = next(c for c in meta["candidates"] if c["key"] == pr["candidate"])
            im = Image.open(pathlib.Path(cands) / pid / f"{c['key']}.png").convert("RGBA")
            master = N.trim(im)
            recipe = {k: v for k, v in c.items() if k not in ("pid", "size", "checks", "key", "error")}
            ceil = ceiling(recipe, c.get("checks", []), manifest.get(pid))
            mine = [v for v in revs.get(pid, []) if v.get("candidate") == pr["candidate"]]
            q = pr.get("quality") or ceil
            cosmetic = any(v.get("defects") for v in mine)  # any reported (cosmetic) defect -> not "clean"
            if q == "verified_clean" and (ceil != "verified_clean" or cosmetic):
                q = "acceptable_source"
            rec.update({"candidate": c["key"], "recipe": recipe, "masterSha256": sha(master), "masterSize": list(master.size),
                        "checks": c.get("checks", []), "ceiling": ceil, "quality": q,
                        "reviews": [{k: v.get(k) for k in ("by", "verdict", "defects", "note")} for v in mine]})
            why = valid_restore(rec)
            if why:  # not enough independent passing reviews -> it stays a placeholder, with the reason recorded
                rec.update({"decision": "placeholder", "reason": f"restore proposal ({c['key']}) not confirmed: {why}",
                            "proposedQuality": rec.pop("quality")})
        else:
            rec["reviews"] = [{k: v.get(k) for k in ("by", "verdict", "defects", "note")} for v in revs.get(pid, [])]
        stats[rec["decision"]] = stats.get(rec["decision"], 0) + 1
        lines.append(json.dumps(rec, ensure_ascii=False, sort_keys=False))
    f = pathlib.Path(out) if out else DECISIONS
    with f.open("a", encoding="utf-8", newline="\n") as h:
        for l in lines:
            h.write(l + "\n")
    return f"recorded {stats} -> {f}"


def main(args) -> str:
    if args.rcmd == "cands":
        return cmd_cands(args.out, args.state, args.catalogs.split(",") if args.catalogs else None,
                         set(args.pids.split(",")) if args.pids else None)
    if args.rcmd == "custom":
        return cmd_custom(args.out, args.pid, args.key, box=args.box.split(",") if args.box else None, raw=args.raw,
                          xrefs=args.xrefs.split(",") if args.xrefs else None,
                          draws=args.draws.split(",") if args.draws else None, keywhite=args.keywhite)
    if args.rcmd == "sheet":
        return cmd_sheet(args.proposals, args.cands, args.out, args.per_sheet)
    if args.rcmd == "sample":
        return cmd_sample(args.out, args.n, args.seed, args.pids.split(",") if args.pids else None)
    if args.rcmd == "build":
        return cmd_build(args.decisions, args.check)
    if args.rcmd == "apply":
        return cmd_apply(args.decisions, args.catalog, args.dry)
    if args.rcmd == "record":
        return cmd_record(args.proposals, args.reviews.split(","), args.cands, args.out)
    raise SystemExit(2)


def add_parser(sub) -> None:
    r = sub.add_parser("recover", help="S8 placeholder recovery (candidates, review sheets, decisions -> v3 assets)")
    rs = r.add_subparsers(dest="rcmd", required=True)
    c = rs.add_parser("cands")
    c.add_argument("--out", required=True)
    c.add_argument("--state", default="needs_review")
    c.add_argument("--catalogs", default=None)
    c.add_argument("--pids", default=None)
    u = rs.add_parser("custom")
    u.add_argument("--out", required=True)
    u.add_argument("--pid", required=True)
    u.add_argument("--key", required=True)
    u.add_argument("--box", default=None, help="page-normalized x0,y0,x1,y1")
    u.add_argument("--raw", action="store_true", help="keep text/vector art (default removes it)")
    u.add_argument("--xrefs", default=None)
    u.add_argument("--draws", default=None, help="drawing indices (dNN keys) instead of xrefs")
    u.add_argument("--keywhite", action="store_true")
    s = rs.add_parser("sheet")
    s.add_argument("--proposals", required=True)
    s.add_argument("--cands", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--per-sheet", type=int, default=12)
    q = rs.add_parser("sample", help="QA sheets of currently shown images (random sample + named pids)")
    q.add_argument("--out", required=True)
    q.add_argument("--n", type=int, default=60)
    q.add_argument("--seed", type=int, default=8)
    q.add_argument("--pids", default=None)
    b = rs.add_parser("build")
    b.add_argument("--decisions", default=None)
    b.add_argument("--check", action="store_true", help="verify recipes against recorded sha256, write nothing")
    a = rs.add_parser("apply")
    a.add_argument("--decisions", default=None)
    a.add_argument("--catalog", default=None)
    a.add_argument("--dry", action="store_true")
    r2 = rs.add_parser("record", help="proposals + reviews -> decision lines (appended)")
    r2.add_argument("--proposals", required=True)
    r2.add_argument("--reviews", required=True, help="comma list of review jsonl files")
    r2.add_argument("--cands", required=True)
    r2.add_argument("--out", default=None)
