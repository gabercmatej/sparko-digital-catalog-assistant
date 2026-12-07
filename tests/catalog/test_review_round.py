"""Review round (1.3.0): the independent reviewer's layouts, ported as regressions.

Every case builds a one-page synthetic catalog and asserts the safety property:
a tile whose printed text the rules cannot fully account for never ends verified;
it goes to needs_review with a specific reason, and no field is invented.

C1 quantity conditions ('2 za', '2 kosa za samo', 'pri nakupu 3 kosov')
C2 a neighbouring tile's price is never paired as the old price
C3 per-unit headline prices ('€/kg', '100 g') and unit price vs price/pack
H1 a percent badge outside the tile is not bound
H2 a 'from' marker not bound to the price
H3 brand only from the lexicon or the name head
H4 deposit ('+ kavcija 0,10 €')
H5 price-like tokens the parser could not use
plus M1 (corrupt overrides), M5 (inferred evidence), M10 (--pages subset),
the run.json reconciliation block and the absence of any confidence key.
"""
import json
import os
import shutil
import sys
import tempfile
import unittest

import pymupdf

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import synth  # noqa: E402
from test_fixround import val  # noqa: E402
from test_pipeline import cli, jl  # noqa: E402


def _page(d):
    pg = synth._new_page(d)
    pg.insert_text((40, 30), synth.VALIDITY, fontname="helv", fontsize=7)
    synth.footer(pg)
    return pg


def _price(pg, x, y, euro, cents, size=30):
    pg.insert_text((x, y), euro, fontname="hebo", fontsize=size)
    pg.insert_text((x + 0.567 * size * len(euro), y - size * 0.47), cents, fontname="hebo",
                   fontsize=size / 2)


def _name(pg, x, y, n, sub=None):
    pg.insert_text((x, y), n, fontname="hebo", fontsize=11)
    if sub:
        pg.insert_text((x, y + 13), sub, fontname="sl", fontsize=7)


# ---- layouts (reviewer cases ce*/cf*) ---------------------------------------------------

def ce1_neighbour_as_old(pg):
    _name(pg, 40, 120, "JABOLKA GALA", "pakirano, 1 kg"); _price(pg, 40, 175, "1", "49", 30)
    _name(pg, 110, 120, "MLEKO ALPSKO", "3,5 % m. m., 1 l"); _price(pg, 110, 175, "2", "29", 20)


def ce1b_neighbour_below_as_old(pg):
    _name(pg, 40, 120, "JABOLKA GALA", "pakirano, 1 kg"); _price(pg, 40, 175, "1", "49", 30)
    _name(pg, 40, 200, "KRUH BELI"); _price(pg, 40, 240, "2", "29", 20)


def ce2_two_for(pg):
    _name(pg, 40, 120, "JOGURT SADNI", "150 g")
    pg.insert_text((40, 170), "2 za", fontname="hebo", fontsize=12)
    _price(pg, 70, 175, "3", "00", 30)


def ce2b_two_kos(pg):
    _name(pg, 40, 120, "JOGURT SADNI", "150 g")
    pg.insert_text((40, 150), "2 kosa za samo", fontname="sl", fontsize=8)
    _price(pg, 40, 185, "3", "00", 30)


def ce3_far_from(pg):
    _name(pg, 40, 120, "CAJ SADNI", "razlicne vrste, 20 vreck")
    pg.insert_text((40, 150), "cene ze od", fontname="sl", fontsize=8)
    _price(pg, 40, 200, "2", "49", 30)


def ce3b_from_word(pg):
    _name(pg, 40, 120, "SMUCARSKA OPREMA", "razlicni modeli")
    pg.insert_text((40, 150), "na voljo od", fontname="sl", fontsize=8)
    _price(pg, 40, 190, "19", "99", 30)


def ce4_deposit(pg):
    _name(pg, 40, 120, "PIVO LASKO", "plocevinka, 0,5 l")
    _price(pg, 40, 175, "0", "99", 30)
    pg.insert_text((40, 190), "+ kavcija 0,10 €", fontname="sl", fontsize=7)


def ce5_whole_euro(pg):
    # whole-euro prices the parser has no cents for (real € glyph via the 'sl' font)
    _name(pg, 40, 120, "TORTA SACHER")
    pg.insert_text((40, 170), "10", fontname="hebo", fontsize=30)
    pg.insert_text((80, 170), "€", fontname="sl", fontsize=20)
    _name(pg, 320, 120, "BOZICNA ZVEZDA")
    pg.insert_text((320, 170), "5 €", fontname="sl", fontsize=30)


def ce6_neighbour_percent(pg):
    _name(pg, 40, 120, "MASLO CAJNO", "250 g"); _price(pg, 40, 175, "2", "49", 30)
    pg.insert_text((95, 172), "-30 %", fontname="hebo", fontsize=14)
    _name(pg, 160, 120, "SIR EDAMEC", "300 g"); _price(pg, 160, 175, "3", "49", 30)


def cf6_attached_percent(pg):
    # the badge sits right at its own price, outside the text box (packshot corner);
    # the next tile's name is near the badge but its price is far: the badge is
    # attached to its own price, not ambiguous
    _name(pg, 40, 120, "MASLO CAJNO", "250 g"); _price(pg, 40, 175, "2", "49", 30)
    pg.insert_text((95, 172), "-30 %", fontname="hebo", fontsize=14)
    _name(pg, 95, 240, "SIR EDAMEC", "300 g"); _price(pg, 95, 300, "3", "49", 30)


def ce7_unit_price_headline(pg):
    _name(pg, 40, 120, "PISCANCJA PRSA", "pakirano, 400 g")
    _price(pg, 40, 175, "8", "99", 30)
    pg.insert_text((85, 175), "€/kg", fontname="sl", fontsize=8)


def ce8_unit_inconsistent(pg):
    _name(pg, 40, 120, "RIZ BASMATI", "500 g")
    pg.insert_text((40, 142), "cena za kg 9,98 €", fontname="sl", fontsize=7)
    _price(pg, 40, 185, "1", "99", 30)


def ce9_small_price(pg):
    _name(pg, 40, 120, "KAKAV MLECNI")
    pg.insert_text((40, 140), "0,99 €", fontname="sl", fontsize=9)


def ce10_brand(pg):
    _name(pg, 40, 120, "SVEZ SIR", "polnomastni, Zelene doline, 200 g"); _price(pg, 40, 175, "1", "49", 30)
    _name(pg, 320, 120, "PRSUT", "narezan, Kras, 100 g"); _price(pg, 320, 175, "2", "49", 30)
    _name(pg, 40, 400, "CAJ", "sadni, Brez kofeina, 20 vreck"); _price(pg, 40, 455, "1", "19", 30)
    _name(pg, 320, 400, "OLJE", "soncnicno, Hladno stiskano, 1 l"); _price(pg, 320, 455, "3", "19", 30)


def ce11_strike_two_products(pg):
    _name(pg, 40, 120, "KAVA ZRNA", "500 g ali 1 kg")
    _price(pg, 40, 175, "5", "99", 30)
    _price(pg, 100, 175, "10", "99", 22)


def cf1_near_from(pg):
    _name(pg, 40, 120, "CAJ SADNI", "različne vrste, 20 vrečk")
    pg.insert_text((40, 148), "že od", fontname="sl", fontsize=8)
    _price(pg, 40, 205, "2", "49", 30)


def cf1b_from_same_line_far(pg):
    _name(pg, 40, 120, "CAJ SADNI", "različne vrste, 20 vrečk")
    pg.insert_text((40, 190), "od", fontname="sl", fontsize=9)
    _price(pg, 90, 190, "2", "49", 30)


def cf2_neighbour_old_far_name(pg):
    _name(pg, 40, 120, "JABOLKA GALA", "pakirano, 1 kg"); _price(pg, 40, 175, "1", "49", 30)
    _price(pg, 110, 175, "2", "29", 20)
    _name(pg, 110, 330, "MLEKO ALPSKO")


def cf4_three_for_two_text(pg):
    _name(pg, 40, 120, "JOGURT SADNI", "150 g")
    pg.insert_text((40, 148), "pri nakupu 3 kosov", fontname="sl", fontsize=8)
    _price(pg, 40, 195, "0", "39", 30)


def cf5_per100g(pg):
    _name(pg, 40, 120, "SIR PARMEZAN", "postrežno")
    _price(pg, 40, 175, "1", "99", 30)
    pg.insert_text((85, 175), "100 g", fontname="sl", fontsize=8)


def cf7_text_that_is_not_a_condition(pg):
    # text near a price that states no condition: a pack-size range, a 3-decimal
    # quantity, and the legal footnote listing what a coupon does not apply to
    _name(pg, 40, 120, "PRALNI PRASEK", "50 pranj, 2,475 kg")
    pg.insert_text((40, 150), "od 300 g do 500 g", fontname="sl", fontsize=8)
    _price(pg, 40, 185, "9", "99", 30)
    pg.insert_text((40, 198), "Kupon ne velja za povratne embalaže in vinjete.", fontname="sl", fontsize=5)
    pg.insert_text((40, 205), "Pri nakupu v spletni trgovini kartica ni potrebna.", fontname="sl", fontsize=5)


def cg1_validity_banner_below(pg):
    # a validity banner printed in name-like bold type right above a price: the sentence
    # head ("... VELJAJO") and its date line are furniture, never a name or a category
    pg.insert_text((40, 110), "CENE V LETAKU VELJAJO", fontname="hebo", fontsize=11)
    pg.insert_text((40, 127), "OD SREDE 2. 12. 2026", fontname="hebo", fontsize=15)
    _price(pg, 40, 185, "12", "99", 30)


def cg2_validity_banner_same_row(pg):
    # the same banner set on one row in two type sizes, the price under the head
    pg.insert_text((40, 120), "CENE V LETAKU VELJAJO", fontname="hebo", fontsize=11)
    pg.insert_text((200, 122), "OD SREDE 2. 12. 2026", fontname="hebo", fontsize=20)
    _price(pg, 60, 175, "12", "99", 30)


def cg3_heading_glued_to_page_header(pg):
    # a section heading and the page's validity header set as one text line: the heading
    # words are the category, the validity statement is not part of it
    pg.insert_text((40, 70), "NEGA IN RAZVAJANJEDO TORKA 8. 12.", fontname="hebo", fontsize=18)
    _name(pg, 40, 150, "KREMA ZA ROKE", "75 ml"); _price(pg, 40, 205, "2", "49", 30)


def _flags(rec):
    return rec.get("flags") or []


def _has_flag(rec, prefix):
    return any(f == prefix or f.startswith(prefix + ":") for f in _flags(rec))


class ReviewRoundTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls._cache = {}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _run(self, layout, *extra):
        key = (layout.__name__,) + extra
        if key in self._cache:
            return self._cache[key]
        pdf = os.path.join(self.tmp, layout.__name__ + ".pdf")
        if not os.path.exists(pdf):
            d = pymupdf.open()
            pg = _page(d)
            layout(pg)
            synth.marked_tile(pg)   # control tile: must still verify
            d.save(pdf)
            d.close()
        out = os.path.join(self.tmp, "out_" + "_".join(key).replace("-", ""))
        p = cli(pdf, "--out", out, "--catalog-id", "rv", *extra)
        self.assertEqual(p.returncode, 0, p.stderr)
        recs = jl(os.path.join(out, "records.jsonl"))
        self._cache[key] = (recs, out)
        return recs, out

    def _recs(self, layout):
        recs, _ = self._run(layout)
        # the control tile verifies with its own price in every layout
        ctrl = [r for r in recs if val(r, "name") == "KRUH CRNI"]
        self.assertEqual(len(ctrl), 1, ctrl)
        self.assertEqual(ctrl[0]["state"], "verified", ctrl[0])
        self.assertEqual(val(ctrl[0], "priceCents"), 219)
        return [r for r in recs if val(r, "name") != "KRUH CRNI"]

    def _one(self, layout, name):
        rs = [r for r in self._recs(layout) if val(r, "name") == name]
        self.assertEqual(len(rs), 1, rs)
        return rs[0]

    def _review(self, rec, reason, flag=None):
        self.assertEqual(rec["state"], "needs_review", rec)
        self.assertEqual(rec.get("stateReason"), reason, rec)
        self.assertTrue(_has_flag(rec, flag or reason), _flags(rec))

    def _no_verified_except_control(self, layout):
        for r in self._recs(layout):
            self.assertNotEqual(r["state"], "verified", r)

    # C2: a neighbour's price is never paired as the regular price
    def test_c2_neighbour_price_not_old(self):
        for layout in (ce1_neighbour_as_old, ce1b_neighbour_below_as_old, cf2_neighbour_old_far_name):
            with self.subTest(layout.__name__):
                recs = self._recs(layout)
                self._no_verified_except_control(layout)
                for r in recs:
                    self.assertIsNone(val(r, "regularPriceCents"), r)
                apple = [r for r in recs if val(r, "name") == "JABOLKA GALA"][0]
                self.assertEqual(val(apple, "priceCents"), 149)
                self.assertTrue(_has_flag(apple, "regular_unproven"), _flags(apple))

    # C1: quantity conditions
    def test_c1_quantity_condition(self):
        for layout in (ce2_two_for, ce2b_two_kos, cf4_three_for_two_text):
            with self.subTest(layout.__name__):
                r = self._one(layout, "JOGURT SADNI")
                self._review(r, "quantity_condition")
                self.assertIsNone(val(r, "multibuy"))

    # H2: a 'from' marker the parser could not bind to the price
    def test_h2_from_price_unbound(self):
        for layout, name in ((ce3_far_from, "CAJ SADNI"), (ce3b_from_word, "SMUCARSKA OPREMA"),
                             (cf1b_from_same_line_far, "CAJ SADNI")):
            with self.subTest(layout.__name__):
                self._review(self._one(layout, name), "from_price_unbound")

    def test_h2_bound_from_is_typed(self):
        r = self._one(cf1_near_from, "CAJ SADNI")
        self.assertEqual(r["kind"], "from_price", r)
        self.assertEqual(val(r, "priceCents"), 249)

    # H4: deposit
    def test_h4_deposit(self):
        r = self._one(ce4_deposit, "PIVO LASKO")
        self._review(r, "deposit_present")
        self.assertEqual(val(r, "priceCents"), 99)

    # H5a: price-like tokens the parser could not use
    def test_h5_whole_euro_needs_review(self):
        for name in ("TORTA SACHER", "BOZICNA ZVEZDA"):
            with self.subTest(name):
                r = self._one(ce5_whole_euro, name)
                self._review(r, "price_like_unparsed")
                self.assertIsNone(val(r, "priceCents"))

    def test_h5_small_price_needs_review(self):
        recs = self._recs(ce9_small_price)
        self.assertTrue(recs)
        for r in recs:
            self.assertEqual(r["state"], "needs_review", r)
        self.assertTrue(any(_has_flag(r, "price_like_unparsed") for r in recs), recs)

    # H1: a percent badge outside the tile is not bound to the neighbour
    def test_h1_percent_unbound(self):
        r = self._one(ce6_neighbour_percent, "MASLO CAJNO")
        self._review(r, "percent_unbound")
        self.assertIsNone(val(r, "discountPercent"))
        for r in self._recs(ce6_neighbour_percent):
            self.assertIsNone(val(r, "discountPercent"), r)

    def test_h1_attached_percent_bound(self):
        r = self._one(cf6_attached_percent, "MASLO CAJNO")
        self.assertFalse(_has_flag(r, "percent_unbound"), _flags(r))
        self.assertEqual(val(r, "discountPercent"), 30)
        self.assertIsNone(val(self._one(cf6_attached_percent, "SIR EDAMEC"), "discountPercent"))

    # C1/H2/H4/H5a false positives: text that names no condition does not demote
    def test_text_without_condition_not_flagged(self):
        r = self._one(cf7_text_that_is_not_a_condition, "PRALNI PRASEK")
        for flag in ("from_price_unbound", "deposit_present", "quantity_condition",
                     "price_like_unparsed"):
            self.assertFalse(_has_flag(r, flag), (flag, _flags(r)))
        self.assertEqual(val(r, "priceCents"), 999)

    # C3: per-unit headline prices
    def test_c3_unit_price_headline(self):
        for layout, name in ((ce7_unit_price_headline, "PISCANCJA PRSA"), (cf5_per100g, "SIR PARMEZAN")):
            with self.subTest(layout.__name__):
                self._review(self._one(layout, name), "unit_price_headline")

    def test_c3_unit_price_inconsistent(self):
        r = self._one(ce8_unit_inconsistent, "RIZ BASMATI")
        self._review(r, "unit_price_inconsistent")

    # H3: brand only from the lexicon or the name head
    def test_h3_brand_gate(self):
        recs = {val(r, "name"): r for r in self._recs(ce10_brand)}
        self.assertEqual(val(recs["SVEZ SIR"], "brand"), "Zelene doline")
        self.assertEqual(val(recs["PRSUT"], "brand"), "Kras")
        self.assertIsNone(val(recs["CAJ"], "brand"))
        self.assertIsNone(val(recs["OLJE"], "brand"))

    # two current prices in one tile: neither verifies, no pairing
    def test_two_prices_one_tile(self):
        recs = self._recs(ce11_strike_two_products)
        self._no_verified_except_control(ce11_strike_two_products)
        for r in recs:
            self.assertIsNone(val(r, "regularPriceCents"), r)

    # M9: a typed non-priced promotion verifies only with its value read
    def test_m9_promo_value_required(self):
        from scripts.catalog.extract.validate import validate  # test_pipeline puts ROOT on sys.path
        ev = [{"text": "x", "method": "native"}]
        validity = {"validFrom": {"value": "2026-12-02"}, "validTo": {"value": "2026-12-08"}}
        def fields(pct):
            return {"name": {"value": "MASLO CAJNO", "evidence": ev},
                    "loyaltyRequired": {"value": False, "evidence": ev},
                    "discountPercent": {"value": pct, "evidence": ev if pct else []}}
        checks, state, reason = validate("percent_off", fields(None), [], validity)
        self.assertEqual((state, reason), ("needs_review", "promo_value_missing"), checks)
        _, state, _ = validate("percent_off", fields(30), [], validity)
        self.assertEqual(state, "verified")

    # no confidence key anywhere
    # 1.3.1: text the pipeline read as a validity statement is never a name or a category
    def _banner(self, layout):
        recs = self._recs(layout)
        for r in recs:
            self.assertNotIn("VELJA", (val(r, "name") or "").upper(), r)
            self.assertNotRegex(val(r, "category") or "", r"\d{1,2}\.\s*\d{1,2}\.", r)
            self.assertNotEqual(r["state"], "verified", r)
        self.assertEqual([val(r, "priceCents") for r in recs if r["kind"] != "non_offer"], [1299])

    def test_validity_banner_below_is_not_a_name(self):
        self._banner(cg1_validity_banner_below)

    def test_validity_banner_same_row_is_not_a_name(self):
        self._banner(cg2_validity_banner_same_row)

    def test_heading_glued_to_page_header_keeps_its_words(self):
        r = self._one(cg3_heading_glued_to_page_header, "KREMA ZA ROKE")
        self.assertEqual(val(r, "category"), "NEGA IN RAZVAJANJE", r)
        self.assertEqual(val(r, "priceCents"), 249)

    def test_no_confidence_key(self):
        for layout in (ce4_deposit, ce10_brand):
            recs, out = self._run(layout)
            for r in recs:
                self.assertNotIn("confidence", r)
                for f in r["fields"].values():
                    self.assertNotIn("confidence", f)
            with open(os.path.join(out, "run.json"), encoding="utf-8") as fh:
                self.assertNotIn('"confidence"', fh.read())

    # H5c: reconciliation block in run.json
    def test_h5c_reconciliation_in_run_json(self):
        _, out = self._run(ce5_whole_euro)
        with open(os.path.join(out, "run.json"), encoding="utf-8") as fh:
            rj = json.load(fh)
        rc = rj["reconciliation"]
        for k in ("perPage", "warningPages", "warningCount", "priceLike", "accounted"):
            self.assertIn(k, rc)
        # the whole-euro tokens are not used by the parser: the page warns, and the tokens
        # also became needs_review groups (test_h5_whole_euro_needs_review)
        self.assertEqual(rc["warningPages"], [0])
        self.assertEqual(rc["warningCount"], 1)
        self.assertEqual(rc["perPage"]["0"]["unaccounted"], 2)
        self.assertEqual(rc["priceLike"] - rc["accounted"], 2)
        _, out = self._run(ce10_brand)
        with open(os.path.join(out, "run.json"), encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["reconciliation"]["warningCount"], 0)

    # M5: inferred year and derived loyalty 'none' carry kind=inferred evidence
    def test_m5_inferred_evidence(self):
        r = self._one(ce10_brand, "SVEZ SIR")
        vf = r["fields"]["validFrom"]["evidence"]
        self.assertTrue(any(e.get("kind") == "inferred" and "year not printed" in e.get("inference", "")
                            for e in vf), vf)
        vt = r["fields"]["validTo"]["evidence"]
        self.assertFalse(any(e.get("kind") == "inferred" for e in vt), vt)
        loy = r["fields"]["loyaltyRequired"]
        self.assertEqual(loy["value"], "none")
        self.assertTrue(all(e.get("kind") == "inferred" for e in loy["evidence"]
                            if e.get("method") == "derived"), loy)
        self.assertTrue(any(e.get("method") == "derived" for e in loy["evidence"]), loy)

    # M10: a --pages subset is never complete
    def test_m10_pages_subset_metadata(self):
        pdf = os.path.join(self.tmp, "two_pages.pdf")
        d = pymupdf.open()
        for _ in range(2):
            pg = _page(d)
            synth.marked_tile(pg)
        d.save(pdf)
        d.close()
        out = os.path.join(self.tmp, "out_two_pages")
        p = cli(pdf, "--out", out, "--catalog-id", "rv", "--pages", "1")
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(os.path.join(out, "run.json"), encoding="utf-8") as fh:
            rj = json.load(fh)
        self.assertIs(rj["complete"], False)
        self.assertEqual(rj["pagesTotal"], 2)
        self.assertEqual(rj["pagesRequested"], "1")
        out2 = os.path.join(self.tmp, "out_two_pages_all")
        p = cli(pdf, "--out", out2, "--catalog-id", "rv")
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(os.path.join(out2, "run.json"), encoding="utf-8") as fh:
            rj = json.load(fh)
        self.assertIs(rj["complete"], True)
        self.assertIsNone(rj["pagesRequested"])

    # M1: a corrupt overrides.jsonl fails the run loudly
    def test_m1_corrupt_overrides_fail(self):
        pdf = os.path.join(self.tmp, "m1.pdf")
        d = pymupdf.open()
        synth.marked_tile(_page(d))
        d.save(pdf)
        d.close()
        out = os.path.join(self.tmp, "out_m1")
        p = cli(pdf, "--out", out, "--catalog-id", "rv")
        self.assertEqual(p.returncode, 0, p.stderr)
        with open(os.path.join(out, "overrides.jsonl"), "w", encoding="utf-8") as fh:
            fh.write('{"not json\n')
        p = cli(pdf, "--out", out, "--catalog-id", "rv")
        self.assertEqual(p.returncode, 2, (p.stdout, p.stderr))
        self.assertIn("overrides", p.stderr)
        self.assertFalse(os.path.exists(os.path.join(out, "run.json")))


if __name__ == "__main__":
    unittest.main()
