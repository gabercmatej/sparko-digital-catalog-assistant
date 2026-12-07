"""Synthetic catalog PDFs for pipeline tests (no real catalog needed).

Page 0: clean offers that should auto-verify.
Page 1: seeded defects (X4) that must end as needs_review / rejected, plus typed
        promotions (from-price) and fine print that must not create a coupon.
"""
from __future__ import annotations

import pymupdf

VALIDITY = "PONUDBA VELJA OD 2. 12. DO 8. 12. 2026"
FOOTER = ("Ponudba izdelkov v katalogu velja od 2. 12. 2026 oziroma do razprodaje zalog, "
          "najkasneje do 8. 12. 2026.")
LOYALTY_MARKED = ("Ugodnosti pri izdelkih, ki so označeni s SPAR plus, veljajo samo ob predložitvi "
                  "SPAR plus kartice.")
_SL = pymupdf.Font("cjk")  # bundled font with Slovene glyphs (base-14 fonts drop č/ž)


def _new_page(d):
    pg = d.new_page(width=595, height=842)
    pg.insert_font(fontname="sl", fontbuffer=_SL.buffer)
    return pg


def _price(pg, x, y, euro, cents):
    pg.insert_text((x, y), euro, fontname="hebo", fontsize=30)
    pg.insert_text((x + 17 * len(euro), y - 14), cents, fontname="hebo", fontsize=15)


def footer(pg, text=FOOTER, loyalty=LOYALTY_MARKED):
    pg.insert_text((40, 830), text, fontname="sl", fontsize=5)
    if loyalty:
        pg.insert_text((40, 837), loyalty, fontname="sl", fontsize=5)


def offer(pg, x, y, name, euro=None, cents=None, regular=None, extra=(), name_size=11):
    if name:
        pg.insert_text((x, y), name, fontname="hebo", fontsize=name_size)
    yy = y + 13
    for e in extra:
        pg.insert_text((x, yy), e, fontname="sl", fontsize=7)
        yy += 9
    if regular:
        pg.insert_text((x, yy), f"redna cena {regular} €", fontname="helv", fontsize=7)
        yy += 9
    if euro is not None:
        _price(pg, x, yy + 26, euro, cents)


def build(path):
    d = pymupdf.open()
    # ---- page 0: clean ------------------------------------------------------------
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    offer(pg, 40, 80, "JABOLKA GALA", "1", "49", regular="1,99", extra=["pakirano, 1 kg"])
    offer(pg, 320, 80, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    offer(pg, 40, 400, "SIR GAUDA", "4", "99", extra=["rezine, 200 g", "s SPAR plus kartico"])
    # ---- page 1: seeded defects -----------------------------------------------------
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    # D1 regular price below the offer price
    offer(pg, 40, 80, "KRUH BELI", "1", "49", regular="0,99", extra=["500 g"])
    # D2 a price with no name anywhere near it
    _price(pg, 330, 120, "2", "29")
    # D3 one name, two equally near prices (left and right)
    pg.insert_text((230, 330), "JOGURT SADNI", fontname="hebo", fontsize=11)
    pg.insert_text((230, 342), "150 g", fontname="helv", fontsize=7)
    _price(pg, 230, 380, "0", "59")
    _price(pg, 300, 380, "0", "79")
    # D4 points badge, no card label
    offer(pg, 40, 560, "KAVA MLETA", "3", "99", extra=["250 g", "10 točk"])
    # D5 from-price: 'od' on the price line
    pg.insert_text((330, 560), "SADJE MIX", fontname="hebo", fontsize=11)
    pg.insert_text((330, 573), "postrežno", fontname="sl", fontsize=7)
    pg.insert_text((330, 608), "od", fontname="helv", fontsize=10)
    _price(pg, 345, 608, "5", "99")
    # D6 exclusion fine print mentioning coupons
    offer(pg, 40, 720, "SVINJSKO STEGNO", "3", "19",
          extra=["brez kosti, 1 kg", "ni možno uveljavljati kuponov"])
    d.save(path, garbage=0, deflate=True)
    d.close()


# ---- fix-round (1.1.0) fixtures: one small PDF per behaviour --------------------------

def _label(pg, n):
    # printed page label: digit-only line at the bottom-left edge
    pg.insert_text((20, 815), str(n), fontname="helv", fontsize=8)


def marked_tile(pg):
    """A natively marked tile far from the others. Since 1.2.0 the marked-only rule
    proves 'none' only when the publication's marks are machine-readable (B2), so a
    realistic marked-only fixture prints at least one native mark."""
    offer(pg, 330, 720, "KRUH CRNI", "2", "19", extra=["500 g", "s SPAR plus kartico"])


def build_validity_conflict(path):
    """F1a: cover and footer state different end dates -> conflict, no catalog window."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 40), "OD 2. 12. DO 8. 12. 2026", fontname="hebo", fontsize=14)
    footer(pg, text=FOOTER.replace("8. 12. 2026", "9. 12. 2026"))
    offer(pg, 40, 120, "JABOLKA GALA", "1", "49", regular="1,99", extra=["pakirano, 1 kg"])
    marked_tile(pg)
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_page_rule(path):
    """F1b: footer rule limits printed pages 2-3 to an earlier end date."""
    d = pymupdf.open()
    rule = "Ponudba na straneh 2-3 velja do 6. 12. 2026."
    for i, name in enumerate(("JABOLKA GALA", "MLEKO ALPSKO", "SIR GAUDA")):
        pg = _new_page(d)
        if i == 0:
            pg.insert_text((40, 40), "OD 2. 12. DO 8. 12. 2026", fontname="hebo", fontsize=14)
        pg.insert_text((40, 823), rule, fontname="sl", fontsize=5)
        footer(pg)
        _label(pg, i + 1)
        offer(pg, 40, 120, name, "1", "49", regular="1,99", extra=["pakirano, 1 kg"])
        if i == 0:
            marked_tile(pg)
    d.save(path, garbage=0, deflate=True)
    d.close()


LOYALTY_ALL = ("Vse cene in ugodnosti v tem katalogu veljajo samo ob predložitvi SPAR plus kartice "
               "v vseh trgovinah SPAR in INTERSPAR.")
LOYALTY_HOLDERS = "Promocija velja za imetnike SPAR plus kartice."


def build_loyalty(path):
    """F2: one page per publication-level loyalty programme.
    p0 marked-only rule + marked tile + unmarked tile; p1 'all prices' rule;
    p2 no SPAR plus anywhere; p3 marked tile but no rule; p4 in-tile holder statement.
    The footer stream is joined across pages, so each page is its own PDF."""
    variants = [
        (LOYALTY_MARKED, True, ()),
        (LOYALTY_ALL, False, ()),
        (None, False, ()),
        (None, True, ()),
        (None, False, (LOYALTY_HOLDERS,)),
    ]
    paths = []
    for i, (rule, marked, stmt) in enumerate(variants):
        d = pymupdf.open()
        pg = _new_page(d)
        pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
        footer(pg, loyalty=rule)
        offer(pg, 40, 120, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l", *stmt])
        if marked:
            offer(pg, 40, 450, "SIR GAUDA", "4", "99", extra=["rezine, 200 g", "s SPAR plus kartico"])
        p = path.replace(".pdf", f"-{i}.pdf")
        d.save(p, garbage=0, deflate=True)
        d.close()
        paths.append(p)
    return paths


def build_unassigned(path):
    """F3: a bare amount printed in an offer's region but not tokenized as its price."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    offer(pg, 40, 120, "JABOLKA GALA", "1", "49", regular="1,99", extra=["pakirano, 1 kg"])
    pg.insert_text((150, 150), "2,49 €", fontname="sl", fontsize=8)
    offer(pg, 320, 450, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    marked_tile(pg)
    d.save(path, garbage=0, deflate=True)
    d.close()


# ---- layout round (1.2.0) fixtures: classes A-D from the blind set-B audit ----------

PROSE = [
    "Sveže in sadno vino z notami zrelih hrušk in cvetja.",
    "Odlično se poda k ribam, testeninam in mehkim sirom.",
    "Postrežemo ga ohlajenega v visokem kozarcu za belo vino.",
    "Grozdje je ročno obrano na sončnih legah ob morju.",
    "Vino je zorelo v jeklenih posodah na finih drožeh.",
    "Okus je svež, mineralen in prijetno dolg v zaključku.",
]


def editorial_tile(pg, x, y, name, sub, euro, cents, regular, badge="-10 %", lines=18):
    """Editorial tile: NAME, subtitle, a long description, then the price cluster at the
    bottom. Returns the y of the price baseline."""
    pg.insert_text((x, y), name, fontname="hebo", fontsize=11)
    yy = y + 13
    pg.insert_text((x, yy), sub, fontname="sl", fontsize=7)
    yy += 11
    for i in range(lines):
        pg.insert_text((x, yy), PROSE[i % len(PROSE)], fontname="sl", fontsize=7)
        yy += 9
    pg.insert_text((x, yy), f"redna cena {regular} €", fontname="helv", fontsize=7)
    py = yy + 30
    _price(pg, x, py, euro, cents)
    if badge:
        pg.insert_text((x + 110, py - 6), badge, fontname="hebo", fontsize=16)
    return py


EDITORIAL = [  # name, subtitle, euro, cents, regular (10 % off)
    ("MALVAZIJA ISTRSKA", "suho, 0,75 l", "4", "49", "4,99"),
    ("REFOSK TERAN", "suho, 0,75 l", "6", "29", "6,99"),
    ("REBULA BRDA", "suho, 0,75 l", "8", "09", "8,99"),
    ("SAUVIGNON STAJERSKA", "polsuho, 0,75 l", "5", "39", "5,99"),
    ("MERLOT VIPAVA", "suho, 0,75 l", "7", "19", "7,99"),
]


def build_editorial_column(path):
    """A: two staggered editorial columns; each price cluster sits 15 pt above the NEXT
    tile's name and ~200 pt below its own name. Greedy nearest binds every price to the
    following tile; the first name has no price above it, the last cluster no name below."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    y = 60
    for name, sub, e, c, reg in EDITORIAL[:3]:
        py = editorial_tile(pg, 40, y, name, sub, e, c, reg)
        y = py + 18
    y = 160
    for name, sub, e, c, reg in EDITORIAL[3:]:
        py = editorial_tile(pg, 320, y, name, sub, e, c, reg)
        y = py + 18
    d.save(path, garbage=0, deflate=True)
    d.close()


THREE_ACROSS = [
    ("CHIANTI CLASSICO", "Italija, suho, 0,75 l", "9", "99", "11,09"),
    ("RIOJA CRIANZA", "Španija, suho, 0,75 l", "8", "49", "9,49"),
    ("BORDEAUX ROUGE", "Francija, suho, 0,75 l", "7", "29", "8,09"),
]


def build_three_across(path):
    """A variant: 3-across grid, staggered ~205 pt; each tile's price is at its bottom
    right, ~230 pt below its own name and right beside the next tile's name."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    for i, (name, sub, e, c, reg) in enumerate(THREE_ACROSS):
        x, y = 20 + 185 * i, 50 + 232 * i
        pg.insert_text((x, y), name, fontname="hebo", fontsize=11)
        pg.insert_text((x, y + 13), sub, fontname="sl", fontsize=7)
        yy = y + 24
        for k in range(20):
            pg.insert_text((x, yy), PROSE[k % len(PROSE)][:34] + ".", fontname="sl", fontsize=6)
            yy += 8
        pg.insert_text((x + 100, y + 196), f"redna cena {reg} €", fontname="helv", fontsize=7)
        _price(pg, x + 140, y + 226, e, c)
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_bauble_loyalty(path):
    """B1: marked-only publication with a native marked tile; a floating
    'NN % PRAZNIČNI POPUST / s SPAR plus kartico' bauble 60-100 pt from its tile.
    Page 1: bauble without percent next to a plain tile, an unrelated tile far away."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    offer(pg, 40, 100, "SIR GAUDA", "4", "99", extra=["rezine, 200 g", "s SPAR plus kartico"])
    offer(pg, 40, 400, "COKOLADA MLECNA", "2", "99", regular="3,99", extra=["100 g"])
    pg.insert_text((200, 400), "25 %", fontname="hebo", fontsize=22)
    pg.insert_text((200, 412), "PRAZNIČNI POPUST", fontname="sl", fontsize=7)
    pg.insert_text((200, 421), "s SPAR plus kartico", fontname="sl", fontsize=7)
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    offer(pg, 40, 100, "KEKSI MASLENI", "1", "49", extra=["150 g"])
    pg.insert_text((190, 112), "PRAZNIČNI POPUST", fontname="sl", fontsize=8)
    pg.insert_text((190, 122), "s SPAR plus kartico", fontname="sl", fontsize=8)
    offer(pg, 40, 600, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_graphic_marks(path):
    """B2: marked-only footer, but no offer page carries a machine-readable mark (the
    marks are artwork). A plain tile and a regular+lower+percent tile."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    offer(pg, 40, 100, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    offer(pg, 40, 450, "JOGURT GRSKI", "1", "50", regular="2,00", extra=["400 g"])
    pg.insert_text((130, 500), "-25 %", fontname="hebo", fontsize=16)
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_badge_neighbour(path):
    """C: a percent-only offer whose big badge sits right beside another tile's name;
    that tile's own price is 60 pt below its name."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    pg.insert_text((40, 120), "MASLO CAJNO", fontname="hebo", fontsize=11)
    pg.insert_text((40, 133), "250 g", fontname="sl", fontsize=7)
    _price(pg, 40, 215, "2", "49")
    pg.insert_text((130, 128), "-20 %", fontname="hebo", fontsize=34)
    pg.insert_text((330, 120), "VSI SIRI V KOSU", fontname="hebo", fontsize=11)
    pg.insert_text((330, 133), "postrežno", fontname="sl", fontsize=7)
    offer(pg, 40, 500, "MLEKO ALPSKO", "0", "99", extra=["3,5 % m. m., 1 l"])
    # a native mark elsewhere: the publication's marks are machine-readable, so the
    # control tile above can prove 'none' (B2 rule)
    offer(pg, 330, 650, "SIR GAUDA", "4", "99", extra=["rezine, 200 g", "s SPAR plus kartico"])
    d.save(path, garbage=0, deflate=True)
    d.close()


def build_variant_prices(path):
    """D: one name with two variant price labels; and an 'od X' price line."""
    d = pymupdf.open()
    pg = _new_page(d)
    pg.insert_text((40, 30), VALIDITY, fontname="helv", fontsize=7)
    footer(pg)
    pg.insert_text((40, 120), "KAVA ZRNA", fontname="hebo", fontsize=11)
    pg.insert_text((40, 135), "500 g", fontname="sl", fontsize=7)
    _price(pg, 40, 170, "5", "99")
    pg.insert_text((130, 135), "1 kg", fontname="sl", fontsize=7)
    _price(pg, 130, 170, "10", "99")
    pg.insert_text((40, 450), "CAJ SADNI", fontname="hebo", fontsize=11)
    pg.insert_text((40, 463), "različne vrste, 20 vrečk", fontname="sl", fontsize=7)
    pg.insert_text((40, 495), "od 2,49", fontname="hebo", fontsize=20)
    d.save(path, garbage=0, deflate=True)
    d.close()
