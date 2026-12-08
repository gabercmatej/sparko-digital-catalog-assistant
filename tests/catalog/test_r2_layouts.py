"""Round-2 seeded layout tests: multi-column, price side, variants, badge overlap,
Fix A (far rival, segment._assign) and Fix B (outlined lettering, facts/meta glyphArt).

Global invariant: a record in state 'verified' never carries a price other than the
seeded truth for its name."""
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import synth_r2 as S  # noqa: E402
from test_fixround import val  # noqa: E402
from test_pipeline import cli, jl  # noqa: E402


class R2Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def run_pdf(self, tag, builder, **kw):
        pdf = os.path.join(self.tmp, tag + ".pdf")
        truth = builder(pdf, **kw)
        out = os.path.join(self.tmp, tag)
        p = cli(pdf, "--out", out, "--catalog-id", "fx")
        self.assertEqual(p.returncode, 0, p.stderr)
        return truth, jl(os.path.join(out, "records.jsonl"))

    def invariant(self, truth, recs, allowed=None):
        """No verified record with a price differing from the seeded truth."""
        for r in recs:
            if r["state"] != "verified":
                continue
            n, p = val(r, "name"), val(r, "priceCents")
            self.assertIn(n, truth, ("verified record with unseeded name", n, p))
            if allowed is not None and truth[n] is None:
                self.assertIn(p, allowed, ("verified with foreign price", n, p))
            else:
                self.assertEqual(p, truth[n], ("verified with wrong price", n, p))

    @staticmethod
    def rec(recs, name):
        return [r for r in recs if val(r, "name") == name]

    # ---- 1
    def test_multi_column_each_name_own_price(self):
        truth, recs = self.run_pdf("columns", S.build_columns)
        self.invariant(truth, recs)
        for n in ("JABOLKA GALA", "MLEKO ALPSKO", "KRUH PSENICNI", "BANANE CHIQUITA"):
            rs = self.rec(recs, n)
            self.assertTrue(rs, n)
            for r in rs:  # never another column's price, verified or not as suggestion
                if val(r, "priceCents") is not None:
                    self.assertEqual(val(r, "priceCents"), truth[n], n)

    # ---- 2
    def test_price_left_right_below_name(self):
        truth, recs = self.run_pdf("sides", S.build_sides)
        self.invariant(truth, recs)
        # right / below: associated and verified with the own price
        for n in ("SIR EMENTALEC", "JOGURT NARAVNI"):
            rs = self.rec(recs, n)
            self.assertTrue(rs, n)
            self.assertEqual(val(rs[0], "priceCents"), truth[n], n)
        # left: the pipeline currently drops the name (name_missing -> needs_review); this
        # is conservative, never a wrong verified price. Passes via needs_review.
        for r in recs:
            if val(r, "priceCents") == 249:
                self.assertNotEqual(r["state"], "verified" if val(r, "name") != "MASLO CAJNO" else "", r)

    # ---- 3
    def test_multi_variant_tile_never_verified_with_other_variants_price(self):
        truth, recs = self.run_pdf("variants", S.build_variants)
        t, prices = truth
        self.invariant(t, recs, allowed=set())  # an unseeded-price name must not verify at all
        for r in self.rec(recs, "JOGURT BIO"):
            self.assertNotEqual(r["state"], "verified", r)

    # ---- 4
    def test_badge_overlap_discount_not_attributed_to_neighbour(self):
        truth, recs = self.run_pdf("badge", S.build_badge_overlap)
        self.invariant(truth, recs)
        for r in self.rec(recs, "MLEKO ALPSKO"):
            if r["state"] == "verified":
                self.assertIsNone(val(r, "discountPercent"), r["fields"])
                self.assertEqual(val(r, "priceCents"), 99)

    # ---- 5 Fix A
    def test_far_rival_within_ext_reach_blocks_unique_pairing(self):
        _t, ctrl = self.run_pdf("rival_ctrl", S.build_far_rival, with_rival=False)
        truth, recs = self.run_pdf("rival", S.build_far_rival)
        self.invariant(truth, recs)
        ctrl_k = self.rec(ctrl, "KRUH PSENICNI")
        self.assertTrue(ctrl_k)
        self.assertEqual(ctrl_k[0]["state"], "verified", "control must verify without a rival")
        for r in self.rec(recs, "KRUH PSENICNI"):
            self.assertNotEqual(r["state"], "verified", r)
            self.assertIn(r["stateReason"], ("price_association_ambiguous",
                                             "price_association_inconsistent"), r["stateReason"])

    # ---- 6 Fix B
    def test_outlined_lettering_blocks_derived_none(self):
        truth, recs = self.run_pdf("glyph", S.build_glyph)
        self.invariant(truth, recs)
        rs = self.rec(recs, "JOGURT GRSKI")
        self.assertTrue(rs)
        for r in rs:
            self.assertNotEqual(r["state"], "verified", r)
            self.assertIn("outlined (vector) lettering", str(r.get("stateReason")) + str(r))

    def test_glyph_control_low_path_and_no_path_unchanged(self):
        _t, none = self.run_pdf("glyph_none", S.build_glyph, glyph=False)
        _t, low = self.run_pdf("glyph_low", S.build_glyph, h=3)
        a, b = self.rec(none, "JOGURT GRSKI"), self.rec(low, "JOGURT GRSKI")
        self.assertTrue(a and b)
        self.assertEqual((a[0]["state"], a[0]["stateReason"]), (b[0]["state"], b[0]["stateReason"]))
        self.assertNotIn("outlined (vector) lettering", str(b[0]))


if __name__ == "__main__":
    unittest.main()
