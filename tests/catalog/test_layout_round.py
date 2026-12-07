"""Layout round (1.2.0): the verification principle on layout families the dev set lacks.

A  price cluster bound to the neighbouring tile (editorial columns, staggered 3-across):
   greedy and the joint reading-direction assignment disagree -> never verified; the
   review suggestion carries the jointly assigned (own) price.
B1 a floating 'PRAZNIČNI POPUST / s SPAR plus kartico' bauble is not bound by proximity:
   the tiles it may belong to get loyalty_undetermined, never a derived 'none'.
B2 marked-only footer but no machine-readable mark on any offer page; and a
   regular + lower price + percent tile without a mark: loyalty_undetermined.
C  a percent-only record never verifies while a price token near its tile is unclaimed.
D  one tile with several current prices -> multi_price_tile; 'od X' -> from_price.
"""
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import synth  # noqa: E402
from test_fixround import run, val  # noqa: E402
from test_pipeline import cli, jl  # noqa: E402


def cents(e, c):
    return int(e) * 100 + int(c)


class LayoutRoundTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _pdf(self, name):
        return os.path.join(self.tmp, name)

    def _records(self, name):
        pdf = self._pdf(name + ".pdf")
        getattr(synth, "build_" + name)(pdf)
        out = self._pdf(name)
        p = cli(pdf, "--out", out, "--catalog-id", "fx")
        self.assertEqual(p.returncode, 0, p.stderr)
        return jl(os.path.join(out, "records.jsonl"))

    def _assert_own_prices(self, recs, tiles):
        own = {name: cents(e, c) for name, _sub, e, c, _reg in tiles}
        seen = set()
        for r in recs:
            n, p = val(r, "name"), val(r, "priceCents")
            if r["state"] == "verified":
                # the guarantee: a verified record never carries another tile's price
                self.assertIn(n, own, r)
                self.assertEqual(p, own[n], (n, p))
            if n in own:
                seen.add(n)
                self.assertNotEqual(r["state"], "verified", n)
                self.assertIn(r["stateReason"], ("price_association_inconsistent",
                                                 "price_association_ambiguous"), n)
                # the joint reading-direction suggestion is the tile's own price
                self.assertEqual(p, own[n], n)
        self.assertEqual(seen, set(own))

    # ---------------------------------------------------------------- A
    def test_editorial_column_cluster_not_bound_to_next_tile(self):
        self._assert_own_prices(self._records("editorial_column"), synth.EDITORIAL)

    def test_three_across_cluster_not_bound_to_adjacent_tile(self):
        recs = self._records("three_across")
        self._assert_own_prices(recs, synth.THREE_ACROSS)
        for r in recs:  # a country in the subtitle is never a brand
            self.assertNotIn(val(r, "brand"), ("Italija", "Španija", "Francija"))

    # ---------------------------------------------------------------- B1
    def test_floating_loyalty_bauble_blocks_derived_none(self):
        recs = {val(r, "name"): r for r in self._records("bauble_loyalty")}
        for n in ("COKOLADA MLECNA", "KEKSI MASLENI"):
            r = recs[n]
            self.assertEqual((r["state"], r["stateReason"]), ("needs_review", "loyalty_undetermined"), n)
            self.assertIsNone(val(r, "loyaltyRequired"), n)
        self.assertEqual(val(recs["COKOLADA MLECNA"], "discountPercent"), 25)
        g = recs["SIR GAUDA"]
        self.assertEqual((g["state"], val(g, "loyaltyRequired")), ("verified", "spar_plus"))
        m = recs["MLEKO ALPSKO"]  # far from the bauble: the marked-only rule still proves 'none'
        self.assertEqual((m["state"], val(m, "loyaltyRequired")), ("verified", "none"))

    # ---------------------------------------------------------------- B2
    def test_marks_not_machine_readable_blocks_derived_none(self):
        recs = {val(r, "name"): r for r in self._records("graphic_marks")}
        for n in ("MLEKO ALPSKO", "JOGURT GRSKI"):
            r = recs[n]
            self.assertEqual((r["state"], r["stateReason"]), ("needs_review", "loyalty_undetermined"), n)
            self.assertIsNone(val(r, "loyaltyRequired"), n)

    def test_discount_structure_without_mark_is_undetermined(self):
        # marks are machine-readable (SIR GAUDA), yet regular + lower + percent with no
        # mark on the tile: the card requirement is unknown, not 'none'
        recs = {val(r, "name"): r for r in self._records("bauble_loyalty")}
        self.assertIsNone(val(recs["COKOLADA MLECNA"], "loyaltyRequired"))

    # ---------------------------------------------------------------- C
    def test_percent_only_never_verifies_next_to_unclaimed_price(self):
        recs = self._records("badge_neighbour")
        by = {val(r, "name"): r for r in recs}
        m = by["MASLO CAJNO"]
        self.assertNotEqual(m["state"], "verified")
        self.assertEqual(m["stateReason"], "price_unassigned")
        self.assertEqual(by["MLEKO ALPSKO"]["state"], "verified")
        self.assertFalse([r for r in recs if r["state"] == "verified"
                          and val(r, "priceCents") is None and val(r, "discountPercent")])

    # ---------------------------------------------------------------- D
    def test_variant_prices_and_od_price(self):
        recs = self._records("variant_prices")
        by = {val(r, "name"): r for r in recs}
        k = by["KAVA ZRNA"]
        self.assertEqual((k["state"], k["stateReason"]), ("needs_review", "multi_price_tile"))
        self.assertFalse([r for r in recs if r["state"] == "verified" and val(r, "priceCents") in (599, 1099)])
        c = by["CAJ SADNI"]
        self.assertEqual((c["kind"], val(c, "priceCents")), ("from_price", 249))


if __name__ == "__main__":
    unittest.main()
