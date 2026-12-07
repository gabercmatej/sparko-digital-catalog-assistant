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
