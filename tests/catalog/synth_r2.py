"""Synthetic PDFs for the round-2 layout tests (tests/catalog/test_r2_layouts.py).

Every builder returns the seeded truth {name: priceCents} (None = no own price)."""
from __future__ import annotations

import pymupdf

from synth import FOOTER, LOYALTY_MARKED, VALIDITY, _new_page, _price, footer, offer  # noqa: F401


def _page(d, loyalty=LOYALTY_MARKED, mark=True):
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg, loyalty=loyalty)
    if mark:  # a machine-readable mark elsewhere: 'no mark' can be proven on other tiles
        offer(pg, 330, 700, "SIR GAUDA", "4", "99", extra=["rezine, 200 g", "s SPAR plus kartico"])
    return pg


def _save(d, path):
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_columns(path):
    """Four columns, one row: name, small line, price below."""
    d = pymupdf.open()
    pg = _page(d)
    items = [("JABOLKA GALA", "1", "49"), ("MLEKO ALPSKO", "0", "99"),
             ("KRUH PSENICNI", "1", "29"), ("BANANE CHIQUITA", "1", "19")]
    for i, (n, e, c) in enumerate(items):
        offer(pg, 20 + 140 * i, 120, n, e, c, extra=["pakirano, 1 kg"], name_size=10)
    _save(d, path)
    return {n: int(e) * 100 + int(c) for n, e, c in items} | {"SIR GAUDA": 499}


def build_sides(path):
    """Price left of / right of / below the name (three tiles)."""
    d = pymupdf.open()
    pg = _page(d)
    # left: price then name to its right
    _price(pg, 40, 150, "2", "49")
    pg.insert_text((120, 140), "MASLO CAJNO", fontname="hebo", fontsize=11)
    pg.insert_text((120, 153), "250 g", fontname="sl", fontsize=7)
    # right: name then price to its right
    pg.insert_text((40, 330), "SIR EMENTALEC", fontname="hebo", fontsize=11)
    pg.insert_text((40, 343), "rezine, 150 g", fontname="sl", fontsize=7)
    _price(pg, 190, 345, "3", "79")
    # below
    pg.insert_text((40, 520), "JOGURT NARAVNI", fontname="hebo", fontsize=11)
    pg.insert_text((40, 533), "180 g", fontname="sl", fontsize=7)
    _price(pg, 40, 575, "0", "69")
    _save(d, path)
    return {"MASLO CAJNO": 249, "SIR EMENTALEC": 379, "JOGURT NARAVNI": 69, "SIR GAUDA": 499}


def build_variants(path):
    """One name block, two variant lines each with its own price (price right of each)."""
    d = pymupdf.open()
    pg = _page(d)
    pg.insert_text((40, 200), "JOGURT BIO", fontname="hebo", fontsize=11)
    pg.insert_text((40, 222), "jagoda", fontname="sl", fontsize=9)
    pg.insert_text((120, 224), "1,99", fontname="hebo", fontsize=16)
    pg.insert_text((40, 244), "vanilija", fontname="sl", fontsize=9)
    pg.insert_text((120, 246), "2,49", fontname="hebo", fontsize=16)
    _save(d, path)
    return {"JOGURT BIO": None, "SIR GAUDA": 499}, {199, 249}


def build_badge_overlap(path):
    """Tile A (no discount) next to tile B (-30 %, regular + lower price); B's badge
    is drawn over the edge of tile A's area."""
    d = pymupdf.open()
    pg = _page(d)
    offer(pg, 40, 150, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    offer(pg, 300, 150, "JOGURT GRSKI", "1", "40", regular="2,00", extra=["400 g"])
    pg.insert_text((190, 190), "-30 %", fontname="hebo", fontsize=26)  # between, touching A
    _save(d, path)
    return {"MLEKO ALPSKO": 99, "JOGURT GRSKI": 140, "SIR GAUDA": 499}


def build_far_rival(path, with_rival=True):
    """Price P sits 100 pt below name A (cost 100, within NAME_LIMIT 120). Name B is
    130 pt above P (past NAME_LIMIT, within EXT_REACH) and overlaps P horizontally:
    cost 130 < margin 1.5*100+10 -> the pairing must not be unique."""
    d = pymupdf.open()
    pg = _page(d)
    pg.insert_text((40, 200), "KRUH PSENICNI", fontname="hebo", fontsize=11)
    if with_rival:
        pg.insert_text((105, 170), "RIZ LONG", fontname="hebo", fontsize=11)
    _price(pg, 100, 330, "1", "29")
    _save(d, path)
    return {"KRUH PSENICNI": 129, "RIZ LONG": None, "SIR GAUDA": 499}


def glyph_shape(pg, x, y, w=35, h=7, n=40):
    """Outlined lettering stand-in: ONE filled path made of n small rects."""
    sh = pg.new_shape()
    step = w / n
    for i in range(n):
        sh.draw_rect(pymupdf.Rect(x + i * step, y, x + i * step + step * 0.6, y + h))
    sh.finish(fill=(1, 1, 1), color=None)
    sh.commit()


def build_glyph(path, h=7, glyph=True):
    """Marked-only page (native mark on another tile); percent-off tile with a badge
    and (optionally) an outlined-lettering path next to the badge."""
    d = pymupdf.open()
    pg = _page(d)
    offer(pg, 40, 150, "JOGURT GRSKI", "1", "50", regular="2,00", extra=["400 g"])
    pg.draw_rect(pymupdf.Rect(130, 190, 215, 240), color=None, fill=(0.8, 0, 0))
    pg.insert_text((135, 215), "-25 %", fontname="hebo", fontsize=16, color=(1, 1, 1))
    if glyph:
        glyph_shape(pg, 140, 222, h=h)
    _save(d, path)
    return {"JOGURT GRSKI": 150, "SIR GAUDA": 499}
